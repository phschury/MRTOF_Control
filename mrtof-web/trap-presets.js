import {readFile, writeFile, rename, unlink} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {validateTrapPreset} from './public/trap-voltages.js';

const version = 1;
const summary = ({id, name, description}) => ({id, name, description});
const nameKey = name => name.toLowerCase();

function failure(message, status) {
  return Object.assign(new Error(message), {httpStatus: status});
}

export function createTrapPresetStore(file, {validate = validateTrapPreset, label = 'trap'} = {}) {
  const path = file instanceof URL ? fileURLToPath(file) : file;
  let queue = Promise.resolve();

  // Serialize read-modify-write transactions, so simultaneous browser saves
  // and deletes cannot overwrite one another's changes.
  function transaction(operation) {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  }

  async function readCollection() {
    let contents;
    try {
      contents = await readFile(path, 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return [];
      throw failure('Could not read the ' + label + ' preset file.', 500);
    }
    try {
      const data = JSON.parse(contents);
      if (data?.version !== version || !Array.isArray(data.presets)) throw Error('Invalid preset collection');
      const ids = new Set(), names = new Set();
      return data.presets.map(entry => {
        const preset = validate(entry, {allowLegacy: true});
        if (typeof entry.id !== 'string' || !entry.id || ids.has(entry.id) || names.has(nameKey(preset.name))) {
          throw Error('Duplicate or missing preset identity');
        }
        ids.add(entry.id);
        names.add(nameKey(preset.name));
        return {id: entry.id, ...preset};
      });
    } catch {
      throw failure('The ' + label + ' preset file is invalid. It has not been modified.', 500);
    }
  }

  async function writeCollection(presets) {
    const temporary = path + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(temporary, JSON.stringify({version, presets}, null, 2) + '\n', {flag: 'wx'});
      await rename(temporary, path);
    } catch {
      await unlink(temporary).catch(() => {});
      throw failure('Could not update the ' + label + ' preset file.', 500);
    }
  }

  return {
    list: () => transaction(async () => (await readCollection()).map(summary)),
    save: input => transaction(async () => {
      const preset = validate(input);
      const presets = await readCollection();
      const existing = presets.find(entry => nameKey(entry.name) === nameKey(preset.name));
      if (input.overwriteId !== undefined) {
        if (!existing || existing.id !== input.overwriteId) {
          throw failure('The saved preset has changed or been removed. Check the name and try again.', 409);
        }
        Object.assign(existing, preset);
        await writeCollection(presets);
        return summary(existing);
      }
      if (existing) throw failure('That name is already in use. Save again to confirm replacement.', 409);
      const entry = {id: randomUUID(), ...preset};
      await writeCollection([...presets, entry]);
      return summary(entry);
    }),
    load: id => transaction(async () => {
      const preset = (await readCollection()).find(entry => entry.id === id);
      if (!preset) throw failure('That preset no longer exists.', 404);
      return preset;
    }),
    delete: (id, confirm) => transaction(async () => {
      if (confirm !== true) throw failure('Confirm deletion before removing a preset.', 400);
      const presets = await readCollection();
      const remaining = presets.filter(entry => entry.id !== id);
      if (remaining.length === presets.length) throw failure('That preset no longer exists.', 404);
      await writeCollection(remaining);
      return remaining.map(summary);
    }),
  };
}
