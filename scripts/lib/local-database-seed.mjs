import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';

/** Called under the database ownership lock, before opening the data directory. */
export function prepareLocalDatabaseSeed(directory) {
  const stateFile = path.join(directory, 'seed-state');
  const saveState = (state) => {
    const temporary = stateFile + '.tmp';
    writeFileSync(temporary, state);
    renameSync(temporary, stateFile);
  };

  if (!existsSync(stateFile) && !existsSync(path.join(directory, 'data'))) {
    mkdirSync(directory, { recursive: true });
    saveState('pending');
  }
  return {
    pending:
      existsSync(stateFile) && readFileSync(stateFile, 'utf8') === 'pending',
    complete: () => saveState('complete'),
  };
}
