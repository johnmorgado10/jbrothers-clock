// Background job (up to 15 minutes): puts a crew clock video back together from its
// pieces, uploads it to Homeworks and attaches it to the visit or property.
// Started by /api/crew/video-finish once every piece has arrived.
import { videoFinish } from "../lib/crew.mjs";
import { getJSON, setJSON } from "../lib/store.mjs";
import { randomToken } from "../lib/security.mjs";

export default async (req) => {
  const { id, token } = await req.json().catch(() => ({}));
  if (!id || !token) return;
  try {
    const r = await videoFinish(String(id), String(token));
    if (r.ok) { console.log(`Video ${id} attached (${r.bytes} bytes).`); return; }
    if (r.meta) await flag(r.meta, r.reason);
  } catch (err) {
    console.error(err);
    const meta = await getJSON(`crew-video-${id}`).catch(() => null);
    if (meta) await flag(meta, err.message);
  }
};

async function flag(meta, reason) {
  const flags = await getJSON("flags", []);
  flags.unshift({ id: randomToken(6), at: new Date().toISOString(), userId: meta.userId, name: meta.by || "", kind: "crew", reason: `A video for visit ${meta.eventId} didn't make it to Homeworks: ${reason}` });
  await setJSON("flags", flags.slice(0, 200));
}
