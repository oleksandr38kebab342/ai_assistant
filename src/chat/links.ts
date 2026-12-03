const URL_PATTERN = /\bhttps?:\/\/[^\s<>()[\]"'`]+|\bwww\.[^\s<>()[\]"'`]+/gi;
const MARKDOWN_LINK = /\[([^\]]+)\]\((\s*(?:https?:\/\/|www\.|\/)[^)]*)\)/gi;
/** "chnu.edu.ua/media/x.pdf" without a protocol: still a URL, and the model should not print it. */
// Not after "@": the domain of an e-mail is part of the address, and the visitor needs it whole.
// The prompt no longer tells the model not to write addresses (this filter is the policy), so the zones
// cover what an answer can plausibly name: generic ones and the country codes of the languages served.
const BARE_DOMAIN =
  /(?<![@\p{L}\d.-])(?:[\p{L}\d-]+\.)+(?:ua|com|org|net|edu|gov|io|info|biz|app|dev|site|online|tech|ai|co|eu|pl|de|uk|ru|fr|it|es|cz|sk|ro|md|by|kz|us|ca|me|tv)\b[^\s<>()[\]"'`]*/giu;

/**
 * Removes every link from the answer. Sources are listed separately under the reply, so a URL in
 * the text is either noise or model invention; the site has had a bare URL in the smoke tests fail
 * even when the domain was real. The label of a markdown link is kept, the target is not.
 */
export function sanitizeLinks(answer: string): string {
  return (
    answer
      .split('\n')
      .map(removeLinksFromLine)
      .join('\n')
      // tidy what is left behind: "Детальніше —  ." / "(  )" / double spaces
      .replace(/\(\s*\)/g, '')
      .split('\n')
      .map((line) => line.replace(/[ \t]{2,}/g, ' ').replace(/[ \t]+([.,;:!?])/g, '$1').trimEnd())
      .map((line) => (/^[\s\-–—•*:.,]+$/.test(line) ? '' : line))
      .join('\n')
      .replace(/[ \t]+$/gm, '')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
  );
}

/**
 * Removes the links from one line. The punctuation that introduced a link ("за адресою: ") goes
 * with it, but only on a line that actually lost a link: "Потрібні документи:" keeps its colon.
 */
function removeLinksFromLine(line: string): string {
  const withoutLinks = line
    .replace(MARKDOWN_LINK, (_match, label: string) => label)
    .replace(URL_PATTERN, '')
    .replace(BARE_DOMAIN, '');
  if (withoutLinks === line) return line;
  return withoutLinks.replace(/[:\-–—]\s*[.,;]*\s*$/, '');
}
