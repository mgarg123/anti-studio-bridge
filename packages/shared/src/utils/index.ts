/**
 * Normalizes Google AI Studio code-block toolbar chrome that Chrome innerText can glue onto
 * diff/JSON headers (e.g. `code Diffdownloadcontent_copyexpand_less--- a/file.cpp`).
 */
export function normalizeAiStudioToolbarGlue(text: string): string {
  return text
    .replace(
      /(?:^|\n|\s)code[\s\n]+[A-Za-z0-9_+#.-]{1,24}[\s\n]*(?:(?:download|content_copy|expand_less|expand_more|play_arrow|check)[\s\n]*){2,}/gi,
      '\n',
    )
    .replace(/([^\n])(diff --git [^\n]*\r?\n)/g, '$1\n$2')
    .replace(/([^\n])(--- (?:a\/|\/dev\/null)[^\n]*\r?\n\+\+\+ )/g, '$1\n$2');
}
