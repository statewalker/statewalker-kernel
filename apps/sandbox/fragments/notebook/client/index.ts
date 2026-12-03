// The notebook's client half: its commands' handlers, the notes in memory.
const notes: string[] = ["Welcome to the notebook."];

export function listNotes(): { notes: string[] } {
  return { notes: [...notes] };
}

export function addNote({ text }: { text: string }): { count: number } {
  notes.push(text);
  return { count: notes.length };
}
