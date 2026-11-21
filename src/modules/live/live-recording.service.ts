import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { LessonType, LiveClassStatus } from '@prisma/client';
import * as crypto from 'crypto';
import { PrismaService } from '../../config/prisma.service';

const RECORDINGS_MODULE_TITLE = 'Live Class Recordings';
/** How long after a class ends we keep looking for its recording. */
const FINALIZE_WINDOW_MS = 24 * 60 * 60 * 1000;

interface EgressInfo {
  id: string;
  /** STARTING | ACTIVE | ENDING | COMPLETE | FAILED | ABORTED | LIMIT_REACHED */
  status: string;
  error?: string;
  file?: { key: string; durationSeconds: number; size: number };
}

/**
 * Records live classes with LiveKit Egress (room composite → MP4) straight into
 * the storage bucket, then publishes the file as a lesson so enrolled students
 * can watch it like any other course video.
 *
 * Off unless LIVE_RECORDING_ENABLED=true: starting a recording hands LiveKit the
 * STORAGE_* credentials so it can upload the file, and Egress is billed per minute.
 *
 * LiveKit cannot call a localhost webhook, so completion is polled: for a few
 * minutes after the class ends, and again whenever classes are listed.
 */
@Injectable()
export class LiveRecordingService {
  private readonly logger = new Logger(LiveRecordingService.name);
  private readonly finalizing = new Set<string>();
  private readonly watching = new Set<string>();

  constructor(
    private prisma: PrismaService,
    private config: ConfigService,
  ) {}

  isEnabled() {
    return (
      this.config.get<string>('LIVE_RECORDING_ENABLED') === 'true' &&
      !!this.config.get<string>('LIVEKIT_API_KEY') &&
      !!this.config.get<string>('STORAGE_ACCESS_KEY') &&
      !!this.config.get<string>('STORAGE_BUCKET')
    );
  }

  /** Begin recording a class that has just gone live. Never throws — a class must start even if recording cannot. */
  async start(liveClass: { id: string; livekitRoomName: string; isRecorded: boolean }) {
    if (!liveClass.isRecorded || !this.isEnabled()) return;
    try {
      const room = liveClass.livekitRoomName;
      // Start is called again when the teacher reloads the page — keep the one recording.
      const running = (await this.listEgress(room)).some((e) => ['STARTING', 'ACTIVE'].includes(e.status));
      if (running) return;

      // The room must exist before a recorder can join it.
      await this.call('RoomService/CreateRoom', { name: room, empty_timeout: 600 }, { roomCreate: true });

      const bucket = this.config.get<string>('STORAGE_BUCKET', '');
      const endpoint = (this.config.get<string>('STORAGE_ENDPOINT') || '')
        .replace(/\/+$/, '')
        .replace(new RegExp(`/${bucket}$`), '');
      await this.call(
        'Egress/StartRoomCompositeEgress',
        {
          room_name: room,
          layout: 'speaker',
          file_outputs: [
            {
              file_type: 'MP4',
              filepath: `videos/live/${liveClass.id}/${Date.now()}.mp4`,
              disable_manifest: true, // no extra .json file next to each recording
              s3: {
                access_key: this.config.get<string>('STORAGE_ACCESS_KEY'),
                secret: this.config.get<string>('STORAGE_SECRET_KEY'),
                region: this.config.get<string>('STORAGE_REGION') || 'auto',
                endpoint: endpoint || undefined,
                bucket,
                force_path_style: true,
              },
            },
          ],
        },
        { roomRecord: true },
      );
      this.logger.log(`Recording started for live class ${liveClass.id}`);
      if (!this.watching.has(liveClass.id)) void this.restartIfAborted(liveClass);
    } catch (err: any) {
      this.logger.warn(`Could not start recording for live class ${liveClass.id}: ${err.message}`);
    }
  }

  /**
   * LiveKit aborts a recording ("Start signal not received") when nobody publishes
   * camera or screen within about 100 seconds — e.g. the teacher is slow to allow
   * camera access. Check a few times and start again while the class is still live.
   */
  private async restartIfAborted(liveClass: { id: string; livekitRoomName: string; isRecorded: boolean }) {
    this.watching.add(liveClass.id);
    try {
      for (let attempt = 0; attempt < 5; attempt++) {
        await new Promise((r) => setTimeout(r, 120000));
        const current = await this.prisma.liveClass.findUnique({ where: { id: liveClass.id }, select: { status: true } });
        if (current?.status !== LiveClassStatus.LIVE) return;
        const egresses = await this.listEgress(liveClass.livekitRoomName).catch(() => null);
        if (!egresses) continue;
        if (egresses.some((e) => e.status === 'ACTIVE')) return; // recording properly
        if (!egresses.some((e) => e.status === 'STARTING')) await this.start(liveClass);
      }
    } finally {
      this.watching.delete(liveClass.id);
    }
  }

  /** Stop the recording and close the room when a class ends, then publish the file once LiveKit has uploaded it. */
  async stop(liveClass: { id: string; livekitRoomName: string; isRecorded: boolean }) {
    if (!this.config.get<string>('LIVEKIT_API_KEY')) return;
    const room = liveClass.livekitRoomName;
    try {
      if (liveClass.isRecorded && this.isEnabled()) {
        for (const e of await this.listEgress(room)) {
          if (['STARTING', 'ACTIVE'].includes(e.status)) {
            await this.call('Egress/StopEgress', { egress_id: e.id }, { roomRecord: true });
          }
        }
      }
    } catch (err: any) {
      this.logger.warn(`Could not stop recording for live class ${liveClass.id}: ${err.message}`);
    }
    // Disconnects anyone still in the room. A room nobody joined does not exist — that is fine.
    await this.call('RoomService/DeleteRoom', { room }, { roomCreate: true }).catch(() => {});

    if (liveClass.isRecorded && this.isEnabled()) void this.pollUntilPublished(liveClass.id);
  }

  /** Publish any finished recordings of recently ended classes. Safe to call often. */
  async finalizePending() {
    if (!this.isEnabled()) return;
    const pending = await this.prisma.liveClass.findMany({
      where: {
        status: LiveClassStatus.ENDED,
        isRecorded: true,
        recordingVideoId: null,
        actualEnd: { gte: new Date(Date.now() - FINALIZE_WINDOW_MS) },
      },
      select: { id: true },
    });
    for (const c of pending) await this.finalize(c.id).catch(() => {});
  }

  // ─── Internals ─────────────────────────────────────────────

  private async pollUntilPublished(classId: string) {
    for (let attempt = 0; attempt < 60; attempt++) {
      await new Promise((r) => setTimeout(r, 5000));
      try {
        if ((await this.finalize(classId)) !== 'pending') return;
      } catch (err: any) {
        this.logger.warn(`Recording check failed for live class ${classId}: ${err.message}`);
      }
    }
  }

  /** 'published' once the lesson exists, 'none' if there is nothing to publish, 'pending' while LiveKit is still working. */
  private async finalize(classId: string): Promise<'published' | 'none' | 'pending'> {
    if (this.finalizing.has(classId)) return 'pending';
    this.finalizing.add(classId);
    try {
      const liveClass = await this.prisma.liveClass.findUnique({ where: { id: classId } });
      if (!liveClass || !liveClass.isRecorded) return 'none';
      if (liveClass.recordingVideoId) return 'published';

      const egresses = await this.listEgress(liveClass.livekitRoomName);
      if (egresses.some((e) => ['STARTING', 'ACTIVE', 'ENDING'].includes(e.status))) return 'pending';

      // A class restarted mid-way leaves several files — publish the longest.
      const done = egresses
        .filter((e) => e.status === 'COMPLETE' && e.file && e.file.size > 0)
        .sort((a, b) => b.file!.durationSeconds - a.file!.durationSeconds)[0];
      if (!done) {
        const reason = egresses.find((e) => e.error)?.error || 'no recording was made';
        this.logger.warn(`Live class ${classId} has no recording: ${reason}`);
        await this.prisma.liveClass.update({ where: { id: classId }, data: { isRecorded: false } });
        return 'none';
      }

      await this.publish(liveClass, done.file!);
      this.logger.log(`Recording of live class ${classId} published (${done.file!.durationSeconds}s)`);
      return 'published';
    } finally {
      this.finalizing.delete(classId);
    }
  }

  private async publish(
    liveClass: { id: string; courseId: string; subjectId: string | null; teacherId: string; title: string; description: string | null },
    file: { key: string; durationSeconds: number },
  ) {
    const videoId = crypto.randomUUID();
    await this.prisma.$transaction(async (tx) => {
      // Claim the class first, so two checks running at once cannot both publish it.
      const claimed = await tx.liveClass.updateMany({
        where: { id: liveClass.id, recordingVideoId: null },
        data: { recordingVideoId: videoId },
      });
      if (!claimed.count) return;

      const subject =
        (liveClass.subjectId && (await tx.subject.findUnique({ where: { id: liveClass.subjectId } }))) ||
        (await tx.subject.findFirst({ where: { courseId: liveClass.courseId }, orderBy: { order: 'asc' } })) ||
        (await tx.subject.create({ data: { courseId: liveClass.courseId, title: 'Live Classes', slug: 'live-classes' } }));

      const module =
        (await tx.module.findFirst({ where: { subjectId: subject.id, title: RECORDINGS_MODULE_TITLE } })) ||
        (await tx.module.create({
          data: {
            subjectId: subject.id,
            title: RECORDINGS_MODULE_TITLE,
            order: await tx.module.count({ where: { subjectId: subject.id } }),
          },
        }));

      const lesson = await tx.lesson.create({
        data: {
          moduleId: module.id,
          teacherId: liveClass.teacherId,
          title: liveClass.title,
          description: liveClass.description,
          type: LessonType.RECORDED_VIDEO,
          order: await tx.lesson.count({ where: { moduleId: module.id } }),
          isPublished: true,
          durationSeconds: file.durationSeconds,
        },
      });
      await tx.video.create({
        data: {
          id: videoId,
          lessonId: lesson.id,
          title: liveClass.title,
          providerName: 'r2',
          providerVideoId: file.key,
          status: 'READY',
          durationSeconds: file.durationSeconds,
          isDrmEnabled: false,
          isWatermarkEnabled: true,
        },
      });
    });
  }

  private async listEgress(roomName: string): Promise<EgressInfo[]> {
    const res = await this.call('Egress/ListEgress', { room_name: roomName }, { roomRecord: true });
    const names = ['STARTING', 'ACTIVE', 'ENDING', 'COMPLETE', 'FAILED', 'ABORTED', 'LIMIT_REACHED'];
    return (res.items || []).map((e: any) => {
      const f = (e.file_results || e.fileResults || [])[0] || e.file;
      const status = typeof e.status === 'number' ? names[e.status] : String(e.status || 'STARTING').replace(/^EGRESS_/, '');
      return {
        id: e.egress_id || e.egressId,
        status,
        error: e.error || undefined,
        file: f?.filename
          ? {
              key: String(f.filename).replace(/^\/+/, ''),
              // LiveKit reports duration in nanoseconds
              durationSeconds: Math.max(1, Math.round(Number(f.duration || 0) / 1e9)),
              size: Number(f.size || 0),
            }
          : undefined,
      };
    });
  }

  /** LiveKit server API (Twirp over HTTPS), authorised with a short-lived token carrying only the grant it needs. */
  private async call(method: string, body: Record<string, unknown>, grant: Record<string, boolean>): Promise<any> {
    const apiKey = this.config.get<string>('LIVEKIT_API_KEY', '');
    const apiSecret = this.config.get<string>('LIVEKIT_API_SECRET', '');
    const host = this.config.get<string>('LIVEKIT_URL', '').replace(/^ws/, 'http').replace(/\/+$/, '');

    const now = Math.floor(Date.now() / 1000);
    const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString('base64url');
    const signingInput = `${enc({ alg: 'HS256', typ: 'JWT' })}.${enc({ iss: apiKey, nbf: now - 5, exp: now + 60, video: grant })}`;
    const token = `${signingInput}.${crypto.createHmac('sha256', apiSecret).update(signingInput).digest('base64url')}`;

    const res = await fetch(`${host}/twirp/livekit.${method}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) {
      let msg = text;
      try { msg = JSON.parse(text).msg || text; } catch { /* not JSON */ }
      throw new Error(`LiveKit ${method} failed (${res.status}): ${msg}`);
    }
    return text ? JSON.parse(text) : {};
  }
}
