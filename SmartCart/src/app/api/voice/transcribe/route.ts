import { getDb } from '@/lib/db/mongodb';
import { parseLanguage } from '@/lib/i18n/language';
import { assertSameOrigin, errorResponse, json } from '@/lib/server/http';
import { requireSession } from '@/lib/server/session-cookie';
import { ValidationError } from '@/lib/shared/errors';
import { audioMimeType, checkTranscribeRateLimit, MAX_AUDIO_BYTES, transcribeSpeech } from '@/lib/voice/transcribe';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
export const maxDuration = 60;

/** Text of a short spoken product search. Body: the recording; ?context= the product being replaced. */
export async function POST(request: Request): Promise<Response> {
  try {
    assertSameOrigin(request);
    const mimeType = audioMimeType(request.headers.get('content-type'));
    const declared = Number(request.headers.get('content-length') ?? 0);
    if (declared > MAX_AUDIO_BYTES) throw new ValidationError('The recording is too long. Say just the product name.');
    const db = await getDb();
    const session = await requireSession(db, request);
    checkTranscribeRateLimit(session._id);
    const audio = Buffer.from(await request.arrayBuffer());
    const params = new URL(request.url).searchParams;
    const context = params.get('context')?.trim().slice(0, 80) || null;
    return json(await transcribeSpeech(audio, mimeType, context, parseLanguage(params.get('language')) ?? undefined));
  } catch (error) {
    return errorResponse(error);
  }
}
