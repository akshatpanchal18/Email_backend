import logger from "../../config/pino";
import { AuditAction, MailboxStatus, Prisma, User } from "../../generated/prisma/client";
import { ApiError } from "../../helper/apiError";
import EmailAttachmentRepository from "../../repository/email-attachment";
import EmailMessageRepository, { ConcurrentDeleteError } from "../../repository/email-message";
import MailboxRepository from "../../repository/mailbox";
import CloudinaryService from "../../service/cloudinary";
import SocketService from "../../service/socket";
import AuditLogService from "../audit-log/audit-log.service";
import { CreateMailboxInput } from "./mailbox.types";

class MailboxService {
  private static readonly DOMAIN_ADDRESS = process.env.DOMAIN_ADDRESS ?? "";
  private static readonly MailboxFields = {
    id: true,
    owner_id: true,
    prefix: true,
    address: true,
    status: true,
    createdAt: true,
    updatedAt: true,
  };
  // Guest, new name → create PUBLIC
  // Guest, existing PUBLIC → return it, log accessed
  // Guest, existing PRIVATE → rejected
  // User already owns one → rejected
  // User, new name → create PRIVATE
  // User, existing PUBLIC → wipe messages, claim it, PRIVATE
  // User, existing PRIVATE → rejected
  static async createMailbox(data: CreateMailboxInput, meta: { ip: string; userAgent: string; deviceInfo?: object }, user?: User) {
    const prefix = data.address.trim().toLowerCase();
    const fullAddress = `${prefix}${this.DOMAIN_ADDRESS}`;

    const existing = await MailboxRepository.findByPrefix(prefix);

    // ---------- Guest ----------
    if (!user) {
      if (!existing) return this.createNew(prefix, fullAddress, MailboxStatus.PUBLIC, meta);

      if (existing.status === MailboxStatus.PUBLIC) {
        await AuditLogService.log({ mailboxId: existing.id, action: AuditAction.MAILBOX_ACCESSED, ...meta });
        return existing;
      }

      // PRIVATE + guest -> deny (and record it)
      // await AuditLogService.log({ mailboxId: existing.id, action: AuditAction.MAILBOX_ACCESS_DENIED, ...meta });
      throw ApiError.conflict("This name is already taken", "NAME_TAKEN", [{ field: "address", message: "This name is already taken", code: "NAME_TAKEN" }]);
    }

    // ---------- Logged-in user ----------
    // Owner re-opening their own mailbox
    if (existing?.owner_id === user.id) {
      await AuditLogService.log({ mailboxId: existing.id, action: AuditAction.MAILBOX_ACCESSED, userId: user.id, ...meta });
      return existing;
    }

    if (await MailboxRepository.existsByOwnerId(user.id)) {
      throw ApiError.conflict("You already have a mailbox. Delete or release it before creating another.", "MAILBOX_ALREADY_EXISTS", [
        { field: "address", message: "You already have a mailbox. Delete or release it before creating another.", code: "MAILBOX_ALREADY_EXISTS" },
      ]);
    }

    if (!existing) return this.createNew(prefix, fullAddress, MailboxStatus.PRIVATE, meta, user);

    if (existing.status === MailboxStatus.PRIVATE) {
      throw ApiError.conflict("This name is already taken", "NAME_TAKEN", [{ field: "address", message: "This name is already taken", code: "NAME_TAKEN" }]);
    }

    // PUBLIC -> claim atomically (only succeeds if it is still PUBLIC)
    // PUBLIC -> claim atomically
    const claimed = await MailboxRepository.claimPublicAndWipe(existing.id, user.id, this.MailboxFields);
    if (!claimed) {
      throw ApiError.conflict("This name is already taken", "NAME_TAKEN", [{ field: "address", message: "This name is already taken", code: "NAME_TAKEN" }]);
    }

    // TODO: purge attachments from Cloudinary (DB cascade won't touch them)

    await AuditLogService.log({
      mailboxId: claimed.id,
      action: AuditAction.MAILBOX_CLAIMED,
      userId: user.id,
      ...meta,
    });
    return claimed;
  }

  private static async createNew(prefix: string, address: string, status: MailboxStatus, meta: { ip: string; userAgent: string; deviceInfo?: object }, user?: User) {
    try {
      const mailbox = await MailboxRepository.create({
        prefix,
        address,
        status,
        ...(user && { user: { connect: { id: user.id } } }),
      });
      await AuditLogService.log({
        mailboxId: mailbox.id,
        action: AuditAction.MAILBOX_CREATED,
        ...(user && { userId: user.id }),
        ...meta,
      });
      return mailbox;
    } catch (e: any) {
      if (e.code === "P2002") throw ApiError.conflict("This name is already taken", "NAME_TAKEN");
      throw e;
    }
  }
  static async getMailbox(id: string) {
    const find_mailbox = await MailboxRepository.findById(id, this.MailboxFields);
    if (!find_mailbox) {
      throw ApiError.conflict("invalid req");
    }
    if (find_mailbox?.status === MailboxStatus.PRIVATE) {
      throw ApiError.forbidden("mailbox is private");
    }
    // Mailbox is not owned → accessible
    return find_mailbox;
  }
  static async getMyMailbox(user: User) {
    const { id } = user;
    // logger.info({id})

    const mailbox = await MailboxRepository.findByOwnerId(id, this.MailboxFields);
    // logger.info({mailbox})

    return Array.isArray(mailbox) ? mailbox : mailbox ? [mailbox] : [];
  }
  static async getEmailMessages(mailboxId: string, page: number, limit: number) {
    const mailbox = await MailboxRepository.findById(mailboxId, {
      id: true,
    });

    if (!mailbox) {
      throw new Error("Mailbox not found");
    }

    return EmailMessageRepository.findByMailboxId(
      mailbox.id,
      {
        id: true,
        message_id: true,
        from: true,
        to: true,
        subject: true,
        text: true,
        html: true,
        raw_size_bytes: true,
        is_read: true,
        receivedAt: true,
        expiresAt: true,
        createdAt: true,
        attachments: true,
      },
      page,
      limit,
    );
  }
  static async markMessageAsRead(mailboxId: string, messageId: string) {
    const message = await EmailMessageRepository.findById(messageId, {
      id: true,
      mailbox_id: true,
      is_read: true,
    });

    if (!message) {
      throw new Error("Message not found");
    }

    // ownership check — make sure this message actually belongs to the mailbox being viewed
    if (message.mailbox_id !== mailboxId) {
      throw new Error("Message does not belong to this mailbox");
    }

    if (message.is_read) {
      return message; // already read, skip write + emit
    }

    const updated = await EmailMessageRepository.markAsRead(messageId);

    // notify any other open tab/device viewing the same mailbox
    SocketService.emitToMailbox(mailboxId, "message_read", {
      messageId: updated.id,
    });

    return updated;
  }
  static async getAttachments(userId: string, mailboxId: string, page: number, limit: number) {
    const [items, total, sum] = await EmailAttachmentRepository.findByUser(userId, {
      mailboxId,
      skip: (page - 1) * limit,
      take: limit,
    });
    return { items, total, sum };
  }
  // MailboxService
  private static ownedBy(userId: string): Prisma.EmailMessageWhereInput {
    return { OR: [{ owner_id: userId }, { mailbox: { owner_id: userId } }] };
  }

  // best-effort: DB is the source of truth, a failed Cloudinary call only orphans a file
  private static async purgeFiles(attachments: { storageKey: string; resource_type: string }[]) {
    const results = await Promise.allSettled(attachments.map((a) => CloudinaryService.delete(a.storageKey, a.resource_type as "image" | "raw" | "video")));
    results.forEach((r, i) => {
      if (r.status === "rejected") {
        console.error("Cloudinary delete failed", attachments[i]!.storageKey, r.reason);
      }
    });
  }

  static async deleteEmailMessage(userId: string, messageId: string) {
    return this.deleteEmailMessages(userId, [messageId]);
  }

  static async deleteEmailMessages(userId: string, messageIds: string[]) {
    const where: Prisma.EmailMessageWhereInput = {
      id: { in: messageIds },
      ...this.ownedBy(userId),
    };

    let result;
    try {
      result = await EmailMessageRepository.deleteWithQuota(where);
    } catch (e) {
      if (e instanceof ConcurrentDeleteError) {
        throw ApiError.conflict("Messages changed while deleting, please retry");
      }
      throw e;
    }

    if (result.count === 0) throw ApiError.notFound("No messages found");

    await this.purgeFiles(result.attachments);
    return { deleted: result.count };
  }

  static async emptyInbox(userId: string) {
    const mailbox = await MailboxRepository.findByOwnerId(userId, { id: true });
    if (!mailbox) throw ApiError.notFound("Mailbox not found");

    const BATCH = 100;
    let total = 0;
    let conflicts = 0;

    // batches keep each transaction small for big inboxes
    while (true) {
      try {
        const { count, attachments } = await EmailMessageRepository.deleteWithQuota({ mailbox_id: mailbox.id }, BATCH);
        if (count === 0) break;
        total += count;
        await this.purgeFiles(attachments);
      } catch (e) {
        if (e instanceof ConcurrentDeleteError && ++conflicts <= 5) continue; // re-read and retry
        throw e;
      }
    }

    return { deleted: total };
  }
}

export default MailboxService;
