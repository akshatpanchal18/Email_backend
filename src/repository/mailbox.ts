import { prisma } from "../config/prisma";
import { MailboxStatus, Prisma } from "../generated/prisma/client";

class MailboxRepository {
  static create(data: Prisma.MailboxCreateInput, select?: Prisma.MailboxSelect) {
    return prisma.mailbox.create({
      data,
      select,
    });
  }

  static findById(id: string, select?: Prisma.MailboxSelect) {
    return prisma.mailbox.findUnique({
      where: { id },
      select,
    });
  }

  static findByPrefix(prefix: string, select?: Prisma.MailboxSelect) {
    return prisma.mailbox.findUnique({
      where: { prefix },
      select,
    });
  }
  static findByAddress(address: string, select?: Prisma.MailboxSelect) {
    return prisma.mailbox.findFirst({
      where: { address },
      select,
    });
  }
  static findByOwnerId(id: string, select?: Prisma.MailboxSelect) {
    return prisma.mailbox.findFirst({
      where: { owner_id: id },
      select,
    });
  }

  static findByIdAndOwnerId(id: string, owner_id: string, select?: Prisma.MailboxSelect) {
    return prisma.mailbox.findFirst({
      where: {
        id,
        owner_id,
      },
      select,
    });
  }

  static findByIdAndPrefix(id: string, prefix: string, select?: Prisma.MailboxSelect) {
    return prisma.mailbox.findFirst({
      where: {
        id,
        prefix,
      },
      select,
    });
  }

  static findMany(where: Prisma.MailboxWhereInput = {}, select?: Prisma.MailboxSelect) {
    return prisma.mailbox.findMany({
      where,
      select,
    });
  }

  static existsByPrefix(prefix: string) {
    return prisma.mailbox.findUnique({
      where: { prefix },
      select: { id: true },
    });
  }
  static existsByOwnerId(owner_id: string) {
    return prisma.mailbox.findFirst({
      where: { owner_id },
      select: { id: true },
    });
  }
  static update(id: string, data: Prisma.MailboxUpdateInput, select?: Prisma.MailboxSelect) {
    return prisma.mailbox.update({
      where: { id },
      data,
      select,
    });
  }

  static deleteManyByMailboxId(mailbox_id: string) {
    return prisma.emailMessage.deleteMany({
      where: { mailbox_id },
    });
  }
  static claimPublicAndWipe(id: string, userId: string, select?: Prisma.MailboxSelect) {
    return prisma.$transaction(async (tx) => {
      // Only succeeds if the mailbox is still PUBLIC at write time
      const { count } = await tx.mailbox.updateMany({
        where: { id, status: MailboxStatus.PUBLIC },
        data: { status: MailboxStatus.PRIVATE, owner_id: userId },
      });
      if (count === 0) return null; // someone else claimed it first

      // Old guest messages are removed together with the ownership change
      await tx.emailMessage.deleteMany({ where: { mailbox_id: id } });

      return tx.mailbox.findUnique({ where: { id }, select });
    });
  }
}

export default MailboxRepository;
