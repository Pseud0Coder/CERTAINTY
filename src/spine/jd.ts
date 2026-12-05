/* Reading a job description's requirement lines. One reader, shared by the
   screening engine and by the JD artifact a candidate or recruiter attaches,
   so a JD yields the same requirements everywhere. */
export type Priority = 'must' | 'nice';
export interface JdLine { text: string; priority: Priority }

/* Requirement lines, split into must and nice by the heading above them. */
export function requirementLines(jd: string): JdLine[] {
  const out: JdLine[] = [];
  let priority: Priority = 'must';
  let inRequirements = false;
  for (const raw of jd.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const isBullet = /^[-*•▪●◦]\s+/.test(line);
    if (!isBullet && line.length <= 70) {
      if (/nice[- ]to[- ]have|preferred|bonus|a plus|desirable|good to have/i.test(line)) { priority = 'nice'; inRequirements = true; continue; }
      if (/what we(?:'|’)re looking for|requirements?|qualifications?|must[- ]have|you (?:have|bring)|skills|essential|about you/i.test(line)) { priority = 'must'; inRequirements = true; continue; }
      if (/responsibilit|what you(?:'|’)ll do|about the role|about us|benefits|perks|we offer/i.test(line)) { inRequirements = false; continue; }
    }
    if (isBullet && inRequirements) out.push({ text: line.replace(/^[-*•▪●◦]\s+/, '').replace(/[.\s]+$/, ''), priority });
  }
  if (out.length) return out;
  /* No headings: take bullets that read as requirements, else sentences that do. */
  const bullets = jd.split(/\r?\n/).map(l => l.trim()).filter(l => /^[-*•▪●◦]\s+/.test(l));
  const pool = bullets.length ? bullets.map(l => l.replace(/^[-*•▪●◦]\s+/, '')) : jd.split(/(?<=[.!?])\s+/);
  return pool.filter(l => /\b(experience|proficien|knowledge|ability|skilled|expertise|familiar|degree|years)\b/i.test(l))
    .map(l => ({ text: l.trim().replace(/[.\s]+$/, ''), priority: (/nice|preferred|bonus|plus/i.test(l) ? 'nice' : 'must') as Priority }));
}
