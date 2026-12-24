// Where commands write their files. Writing to the current folder is the default, but every path
// is made absolute (so it can be printed in full) and nothing existing is replaced unless the
// user passed --force.
import fs from 'node:fs';
import path from 'node:path';

export class OutputExistsError extends Error {
  constructor(message) {
    super(message);
    this.name = 'OutputExistsError';
    this.code = 'EEXIST';
  }
}

/** Absolute path for an output file; refuses an existing file unless force. Creates the parent. */
export function resolveOutputFile(requested, defaultPath, { force = false } = {}) {
  const file = path.resolve(requested || defaultPath);
  if (fs.existsSync(file)) {
    if (fs.statSync(file).isDirectory()) throw new OutputExistsError(`${file} is a folder; give a file path with --output.`);
    if (!force) throw new OutputExistsError(`${file} already exists. Use --force to overwrite it, or choose another path with --output.`);
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return file;
}

/** Writes content to an output file; with force false the write itself is exclusive (no race). */
export function writeOutputFile(file, content, { force = false } = {}) {
  try {
    fs.writeFileSync(file, content, { flag: force ? 'w' : 'wx' });
  } catch (err) {
    if (err.code === 'EEXIST') throw new OutputExistsError(`${file} already exists. Use --force to overwrite it, or choose another path with --output.`);
    throw err;
  }
  return file;
}

/** Absolute path for an output folder; refuses a non-empty existing folder unless force. Creates it. */
export function prepareOutputDir(requested, defaultPath, { force = false } = {}) {
  const dir = path.resolve(requested || defaultPath);
  if (fs.existsSync(dir)) {
    if (!fs.statSync(dir).isDirectory()) throw new OutputExistsError(`${dir} exists and is not a folder.`);
    if (!force && fs.readdirSync(dir).length > 0) throw new OutputExistsError(`${dir} is not empty. Use --force to write into it, or choose another folder with --output.`);
  }
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}
