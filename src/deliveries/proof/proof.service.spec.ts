import { DeliveryStatus } from '@prisma/client';
import { Test, TestingModule } from '@nestjs/testing';
import { NotFoundException } from '@nestjs/common';

import { ProofService } from './proof.service';
import { PrismaService } from '../../prisma/prisma.service';
import { StorageService } from '../../storage/storage.service';
import { createMockPrismaService } from '../../test/prisma-mock';

describe('ProofService', () => {
  let service: ProofService;
  let prisma: ReturnType<typeof createMockPrismaService>;
  let storage: { storePodImage: jest.Mock };

  const userId = 'user-1';

  beforeEach(async () => {
    prisma = createMockPrismaService();
    storage = {
      storePodImage: jest.fn().mockResolvedValue('https://img/pod.jpg'),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ProofService,
        { provide: PrismaService, useValue: prisma },
        { provide: StorageService, useValue: storage },
      ],
    }).compile();

    service = module.get<ProofService>(ProofService);
  });

  afterEach(() => jest.clearAllMocks());

  describe('createAutoProof', () => {
    it('records where, when and to whom, and no photo because nobody took one', async () => {
      prisma.proofOfDelivery.findUnique.mockResolvedValue(null);
      prisma.proofOfDelivery.create.mockResolvedValue({ id: 'pod-1' });

      const dca = new Date('2026-06-01T00:00:00.000Z');
      const result = await service.createAutoProof('d-1', dca, {
        lat: -6.9,
        lng: 107.6,
        recipientName: 'Budi',
      });

      expect(prisma.proofOfDelivery.create).toHaveBeenCalledWith({
        data: {
          deliveryId: 'd-1',
          deliveryCreatedAt: dca,
          lat: -6.9,
          lng: 107.6,
          recipientName: 'Budi',
        },
      });
      expect(result).toEqual({ id: 'pod-1' });
    });

    it('is idempotent — returns the existing proof', async () => {
      prisma.proofOfDelivery.findUnique.mockResolvedValue({
        id: 'pod-existing',
      });

      const result = await service.createAutoProof('d-1', new Date(), {});

      expect(prisma.proofOfDelivery.create).not.toHaveBeenCalled();
      expect(result).toEqual({ id: 'pod-existing' });
    });
  });

  describe('submitProof', () => {
    it('refuses to mint proof for a delivery that never completed', async () => {
      // Ungated, this created proof for a CANCELED or still-PENDING delivery — and
      // because it upserts, let the owner overwrite the lat/lng/recipientName
      // recorded at the real handoff with their own values, or with nulls.
      for (const status of [
        DeliveryStatus.CANCELED,
        DeliveryStatus.PENDING,
        DeliveryStatus.IN_TRANSIT,
      ]) {
        prisma.delivery.findUnique.mockResolvedValue({
          id: 'd-1',
          userId,
          receiver: 'Rina',
          status,
        });

        await expect(
          service.submitProof(userId, 'd-1', { photoBase64: 'abc' }),
        ).rejects.toMatchObject({ status: 409 });
      }
      expect(prisma.proofOfDelivery.upsert).not.toHaveBeenCalled();
    });

    const delivered = {
      id: 'd-1',
      userId,
      receiver: 'Rina',
      toLat: -6.9,
      toLng: 107.6,
      status: DeliveryStatus.DELIVERED,
      createdAt: new Date('2026-06-01T00:00:00.000Z'),
    };
    const photoUrl = 'https://img/pod.jpg';

    it('adds the photo and the notes, and nothing else, to what the handoff recorded', async () => {
      prisma.delivery.findUnique.mockResolvedValue(delivered);
      prisma.proofOfDelivery.upsert.mockResolvedValue({ id: 'pod-1' });

      // Where the phone is now. Older versions of the app send that along.
      const result = await service.submitProof(userId, 'd-1', {
        photoBase64: 'abc',
        notes: 'left at door',
        lat: 1,
        lng: 2,
      });

      expect(storage.storePodImage).toHaveBeenCalledWith('d-1', 'abc');
      const arg = prisma.proofOfDelivery.upsert.mock.calls[0][0];
      expect(arg.where).toEqual({ deliveryId: 'd-1' });
      expect(arg.update).toEqual({ photoUrl, notes: 'left at door' });
      expect(result).toEqual({ id: 'pod-1' });
    });

    it('leaves the photo and the notes alone when they are not sent along', async () => {
      prisma.delivery.findUnique.mockResolvedValue(delivered);

      await service.submitProof(userId, 'd-1', {});

      const { update } = prisma.proofOfDelivery.upsert.mock.calls[0][0];
      expect(update).toEqual({ photoUrl: undefined, notes: undefined });
    });

    it('still records where and to whom when that failed at the handoff', async () => {
      prisma.delivery.findUnique.mockResolvedValue(delivered);

      await service.submitProof(userId, 'd-1', {
        photoBase64: 'abc',
        lat: 1,
        lng: 2,
      });

      const { create } = prisma.proofOfDelivery.upsert.mock.calls[0][0];
      expect(create).toEqual({
        deliveryId: 'd-1',
        deliveryCreatedAt: delivered.createdAt,
        recipientName: 'Rina',
        lat: -6.9,
        lng: 107.6,
        photoUrl,
      });
    });

    it("throws NotFound for another user's delivery", async () => {
      prisma.delivery.findUnique.mockResolvedValue({
        id: 'd-1',
        userId: 'other',
      });

      await expect(service.submitProof(userId, 'd-1', {})).rejects.toThrow(
        NotFoundException,
      );
    });
  });

  describe('getProof', () => {
    it('returns the proof for an owned delivery', async () => {
      prisma.delivery.findUnique.mockResolvedValue({ id: 'd-1', userId });
      prisma.proofOfDelivery.findUnique.mockResolvedValue({ id: 'pod-1' });

      const result = await service.getProof(userId, 'd-1');

      expect(result).toEqual({ id: 'pod-1' });
    });

    it('throws NotFound when no proof exists', async () => {
      prisma.delivery.findUnique.mockResolvedValue({ id: 'd-1', userId });
      prisma.proofOfDelivery.findUnique.mockResolvedValue(null);

      await expect(service.getProof(userId, 'd-1')).rejects.toThrow(
        NotFoundException,
      );
    });
  });
});
