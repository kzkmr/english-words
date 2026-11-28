/**
 * Parse multiline text into { word, meaning } entries.
 * Supports:
 *   - Tab-separated (spreadsheets): ubiquitous\t至る所にある
 *   - Comma-separated (CSV): ubiquitous, 至る所にある
 *   - Colon / full-width colon: ubiquitous: 至る所にある / ubiquitous：至る所にある
 *   - Dash with spaces: ubiquitous - 至る所にある
 */
export function parseBulkWords(rawText) {
  if (!rawText || typeof rawText !== 'string') return [];

  const lines = rawText
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));

  const results = [];
  for (const line of lines) {
    let word = '';
    let meaning = '';

    if (line.includes('\t')) {
      const idx = line.indexOf('\t');
      word = line.slice(0, idx);
      meaning = line.slice(idx + 1);
    } else if (line.includes(',')) {
      const idx = line.indexOf(',');
      word = line.slice(0, idx);
      meaning = line.slice(idx + 1);
    } else if (line.includes('：')) {
      const idx = line.indexOf('：');
      word = line.slice(0, idx);
      meaning = line.slice(idx + 1);
    } else if (line.includes(':')) {
      const idx = line.indexOf(':');
      word = line.slice(0, idx);
      meaning = line.slice(idx + 1);
    } else if (line.includes(' - ')) {
      const idx = line.indexOf(' - ');
      word = line.slice(0, idx);
      meaning = line.slice(idx + 3);
    } else {
      continue;
    }

    const clean = (value) => value.trim().replace(/^["']|["']$/g, '').trim();
    const cleanedWord = clean(word);
    const cleanedMeaning = clean(meaning);

    if (cleanedWord && cleanedMeaning) {
      results.push({ word: cleanedWord, meaning: cleanedMeaning });
    }
  }

  return results;
}

export function isHourWithinWindow(hour, startHour, endHour) {
  if (startHour <= endHour) {
    return hour >= startHour && hour <= endHour;
  }
  return hour >= startHour || hour <= endHour;
}
