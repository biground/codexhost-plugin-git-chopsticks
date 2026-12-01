/**
 * Lightweight Unified Diff parser producing dual line-numbered rows.
 */

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

export function parseUnifiedDiff(diffText) {
  if (!diffText || typeof diffText !== "string") {
    return { files: [], isEmpty: true };
  }

  const lines = diffText.split(/\r?\n/);
  const files = [];
  let currentFile = null;
  let oldLine = 0;
  let newLine = 0;

  const ensureFile = (header = "") => {
    if (!currentFile) {
      currentFile = { header, oldPath: "", newPath: "", binary: false, rows: [] };
      files.push(currentFile);
    }
    return currentFile;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];

    if (line.startsWith("diff --git ")) {
      currentFile = { header: line, oldPath: "", newPath: "", binary: false, rows: [] };
      files.push(currentFile);
      continue;
    }

    if (line.startsWith("--- ")) {
      ensureFile().oldPath = line.slice(4).trim();
      continue;
    }

    if (line.startsWith("+++ ")) {
      ensureFile().newPath = line.slice(4).trim();
      continue;
    }

    if (
      line.startsWith("index ") ||
      line.startsWith("new file mode") ||
      line.startsWith("deleted file mode") ||
      line.startsWith("old mode") ||
      line.startsWith("new mode") ||
      line.startsWith("similarity index") ||
      line.startsWith("rename from ") ||
      line.startsWith("rename to ")
    ) {
      continue;
    }

    if (line.startsWith("Binary files ") || line === "GIT binary patch") {
      const f = ensureFile();
      f.binary = true;
      f.rows.push({ type: "meta", oldNum: null, newNum: null, text: line });
      continue;
    }

    const hunk = HUNK_RE.exec(line);
    if (hunk) {
      const f = ensureFile();
      oldLine = Number.parseInt(hunk[1], 10);
      newLine = Number.parseInt(hunk[3], 10);
      f.rows.push({ type: "hunk", oldNum: null, newNum: null, text: line });
      continue;
    }

    if (!currentFile) continue;

    if (line.startsWith("+")) {
      currentFile.rows.push({
        type: "add",
        oldNum: null,
        newNum: newLine,
        text: line.slice(1),
      });
      newLine += 1;
    } else if (line.startsWith("-")) {
      currentFile.rows.push({
        type: "del",
        oldNum: oldLine,
        newNum: null,
        text: line.slice(1),
      });
      oldLine += 1;
    } else if (line.startsWith(" ")) {
      currentFile.rows.push({
        type: "ctx",
        oldNum: oldLine,
        newNum: newLine,
        text: line.slice(1),
      });
      oldLine += 1;
      newLine += 1;
    } else if (line.startsWith("\\ No newline")) {
      currentFile.rows.push({ type: "meta", oldNum: null, newNum: null, text: line });
    }
  }

  return { files, isEmpty: files.length === 0 || files.every((f) => f.rows.length === 0) };
}
