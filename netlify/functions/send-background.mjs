// Background function: sends a queued notice to its recipients (can run for several minutes).
import { eq, sigFor, processNotice } from '../lib/core.mjs';

export default async (req) => {
  try {
    const { id, sig } = await req.json();
    if (!id || !eq(sig || '', sigFor(id))) return;
    await processNotice(id);
  } catch (e) {
    console.error('send-background failed:', e.message);
  }
};
