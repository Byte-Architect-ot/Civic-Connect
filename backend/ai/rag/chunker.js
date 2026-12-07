/**
 * Structural & Recursive Text Chunker with Overlap.
 * Preserves Markdown/section headings as metadata so retrieved chunks carry citation context.
 */

const DEFAULT_SEPARATORS = ['\n## ', '\n### ', '\n\n', '\n', '. ', ' '];

/**
 * Extract Markdown/plain section blocks first so headings stay attached to their chunks.
 */
function splitIntoSections(text) {
  const normalized = String(text || '').replace(/\r\n/g, '\n').trim();
  if (!normalized) return [];

  const lines = normalized.split('\n');
  const sections = [];
  let currentHeading = 'General';
  let buffer = [];

  for (const line of lines) {
    const headingMatch = line.match(/^#{1,4}\s+(.+)$/);
    if (headingMatch) {
      if (buffer.length > 0) {
        const body = buffer.join('\n').trim();
        if (body) sections.push({ section: currentHeading, text: body });
        buffer = [];
      }
      currentHeading = headingMatch[1].trim();
      buffer.push(line);
    } else {
      buffer.push(line);
    }
  }

  if (buffer.length > 0) {
    const body = buffer.join('\n').trim();
    if (body) sections.push({ section: currentHeading, text: body });
  }

  return sections;
}

/**
 * Recursively split a string using decreasingly coarse separators.
 */
function recursiveSplit(text, chunkSize, separators = DEFAULT_SEPARATORS) {
  if (text.length <= chunkSize) {
    return [text];
  }

  const [sep, ...restSeps] = separators;
  if (!sep) {
    // Hard slice fallback
    const pieces = [];
    for (let i = 0; i < text.length; i += chunkSize) {
      pieces.push(text.slice(i, i + chunkSize));
    }
    return pieces;
  }

  const parts = text.split(sep).filter(Boolean);
  if (parts.length <= 1) {
    return recursiveSplit(text, chunkSize, restSeps);
  }

  const merged = [];
  let current = '';

  for (const part of parts) {
    const candidate = current ? `${current}${sep}${part}` : part;
    if (candidate.length <= chunkSize) {
      current = candidate;
    } else {
      if (current) merged.push(current);
      if (part.length > chunkSize) {
        merged.push(...recursiveSplit(part, chunkSize, restSeps));
        current = '';
      } else {
        current = part;
      }
    }
  }
  if (current) merged.push(current);

  return merged;
}

/**
 * Apply sliding overlap between adjacent chunks to preserve cross-boundary context.
 */
function applyOverlap(pieces, chunkSize, chunkOverlap) {
  if (pieces.length <= 1 || chunkOverlap <= 0) return pieces;

  const result = [pieces[0]];
  for (let i = 1; i < pieces.length; i++) {
    const prev = pieces[i - 1];
    const overlapPrefix = prev.slice(Math.max(0, prev.length - chunkOverlap)).trimStart();
    const combined = overlapPrefix ? `${overlapPrefix}\n${pieces[i]}` : pieces[i];
    result.push(combined.slice(0, chunkSize + chunkOverlap));
  }
  return result;
}

/**
 * Chunk a document into structural, overlapping chunks.
 * @returns {Array<{ chunkIndex: number, section: string, content: string }>}
 */
function chunkDocument(text, { chunkSize = 800, chunkOverlap = 150 } = {}) {
  const sections = splitIntoSections(text);
  const chunks = [];
  let index = 0;

  for (const sec of sections) {
    const rawPieces = recursiveSplit(sec.text, chunkSize);
    const overlapped = applyOverlap(rawPieces, chunkSize, chunkOverlap);
    for (const content of overlapped) {
      const cleaned = content.trim();
      if (!cleaned) continue;
      chunks.push({
        chunkIndex: index++,
        section: sec.section,
        content: cleaned,
      });
    }
  }

  return chunks;
}

module.exports = {
  chunkDocument,
  splitIntoSections,
  recursiveSplit,
};
