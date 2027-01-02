import { Injectable, Logger } from '@nestjs/common';
import { DeliveryStatus } from '@prisma/client';

import {
  AppConflictException,
  AppNotFoundException,
} from '../../common/exceptions/app-exception';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../storage/storage.service';
import { SubmitProofDto } from './dto/submit-proof.dto';

@Injectable()
export class ProofService {
  private readonly logger = new Logger(ProofService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly storage: StorageService,
  ) {}

  /**
   * Auto-creates a proof when a delivery is delivered: where, when and to whom. Without a
   * photo, because nobody took one; the owner can add it with submitProof().
   * Idempotent: returns the existing proof if one was already recorded.
   */
  async createAutoProof(
    deliveryId: string,
    deliveryCreatedAt: Date,
    opts: { lat?: number; lng?: number; recipientName?: string | null },
  ) {
    const existing = await this.prisma.proofOfDelivery.findUnique({
      where: { deliveryId },
    });
    if (existing) return existing;

    const proof = await this.prisma.proofOfDelivery.create({
      data: {
        deliveryId,
        deliveryCreatedAt,
        lat: opts.lat ?? null,
        lng: opts.lng ?? null,
        recipientName: opts.recipientName ?? null,
      },
    });

    this.logger.log(`Proof of delivery recorded for ${deliveryId}`);
    return proof;
  }

  /**
   * Owner-submitted proof (e.g. recipient confirms receipt with a photo).
   * Upserts, because the proof without a photo exists already.
   */
  async submitProof(userId: string, deliveryId: string, dto: SubmitProofDto) {
    const delivery = await this.requireOwnedDelivery(userId, deliveryId);

    // Proof of delivery only means anything once the package actually changed
    // hands. Ungated, this minted proof for a CANCELED or still-PENDING delivery,
    // and — because it upserts — let the owner overwrite the lat/lng/recipientName
    // recorded at the real handoff with their own values, or with nulls. The
    // sibling RatingService.rate gates the same way.
    if (delivery.status !== DeliveryStatus.DELIVERED) {
      throw new AppConflictException('error.delivery.proof.not_delivered', {
        status: delivery.status,
      });
    }

    const data = {
      // undefined leaves the photo that is there alone
      photoUrl: dto.photoBase64
        ? await this.storage.storePodImage(deliveryId, dto.photoBase64)
        : undefined,
      recipientName: dto.recipientName ?? delivery.receiver,
      lat: dto.lat ?? null,
      lng: dto.lng ?? null,
      notes: dto.notes ?? null,
    };

    return this.prisma.proofOfDelivery.upsert({
      where: { deliveryId },
      update: data,
      create: { deliveryId, deliveryCreatedAt: delivery.createdAt, ...data },
    });
  }

  async getProof(userId: string, deliveryId: string) {
    await this.requireOwnedDelivery(userId, deliveryId);

    const proof = await this.prisma.proofOfDelivery.findUnique({
      where: { deliveryId },
    });
    if (!proof) {
      throw new AppNotFoundException('error.delivery.proof.not_found', {
        id: deliveryId,
      });
    }
    return proof;
  }

  private async requireOwnedDelivery(userId: string, deliveryId: string) {
    const delivery = await this.prisma.delivery.findFirst({
      where: { id: deliveryId },
    });
    if (!delivery || delivery.userId !== userId) {
      throw new AppNotFoundException('error.delivery.not_found', {
        id: deliveryId,
      });
    }
    return delivery;
  }
}
