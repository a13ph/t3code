import { Directory, File, Paths } from "expo-file-system";

import type { VoiceTakeFiles } from "./pendingTakeStorage";

function folder() {
  const directory = new Directory(Paths.document, "voice-takes");
  directory.create({ idempotent: true, intermediates: true });
  return directory;
}

/** The kept takes, in the app's documents. */
export const voiceTakeFiles: VoiceTakeFiles = {
  list: () =>
    folder()
      .list()
      .flatMap((entry) => (entry instanceof File ? [entry.name] : [])),
  uri: (name) => new File(folder(), name).uri,
  read: (name) => new File(folder(), name).textSync(),
  write: (name, text) => {
    const part = new File(folder(), `${name}.part`);
    part.writeSync(text);
    part.moveSync(new File(folder(), name));
  },
  copy: (recording, name) => new File(recording).copySync(new File(folder(), name)),
  remove: (name) => {
    const file = new File(folder(), name);
    if (file.exists) file.delete();
  },
};
