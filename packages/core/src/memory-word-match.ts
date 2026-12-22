// ---------------------------------------------------------------------------
// Word matching for memory recall.
//
// Similarity compares meanings, and is weak on names, codes and other words
// that carry little meaning of their own. This contract answers one question
// about them: how much of what the user asked about does a memory say in the
// same words?
//
//   match = the message's distinct subject words found in the memory
//           ÷ the message's distinct subject words                       0–1
//
// It is used in two ways, both bounded, by the vector path and the fallback:
//   - ranking: a match raises the relevance score (memory-relevance.ts);
//   - the floor: a memory at most MEMORY_WORD_MATCH_FLOOR_RELIEF below the
//     similarity floor is recalled when it matches at least half the words.
//     A memory less similar than that is never recalled, whatever it says.
//
// Pure: no I/O, no clock, no randomness.
// ---------------------------------------------------------------------------

/** The most subject words read from one message. */
export const MEMORY_WORD_MATCH_MAX_WORDS = 12;
/** The share of the message's subject words a memory below the floor must contain. */
export const MEMORY_WORD_MATCH_MINIMUM = 0.5;
/** How far below the similarity floor a word match can still be recalled. */
export const MEMORY_WORD_MATCH_FLOOR_RELIEF = 0.1;

/**
 * Words that say nothing about WHICH memory is meant: grammar, in English and
 * Hinglish, and the framing every stored memory shares ("User prefers …").
 */
const COMMON_WORDS: ReadonlySet<string> = new Set(
  `about after again all also and any are because been before being but can could did does doing done don
   for from get give had has have her here him his how into its just let like make may might more most much
   not now off one only our out over please should show some such tell than thank that the their them then
   there these they thing this those through too under very was were what when where which while who whom
   whose why will with would yes you your
   user use used using prefer preferred preference want wanted need know remember memory say said jarvis
   aap aapka aapke aapki abhi apna apne apni aur batao bhi chahiye gaya hai hain haan hota hoti hum hamara hamare
   hamari isko iska iske iski kaise kab kahan karna karne karo karta karte karti kaun kiya kuch kya kyu kyun
   lekin main mein mera mere meri mujhe nahi nahin par raha rahe rahi sab tha thi toh tum tumhara tumhare tumhari
   usko uska uske uski wala wale wali woh yaad yeh`.split(/\s+/)
);

/** Lower case, and one form for a plural and its singular. */
function normalizeWord(word: string): string {
  return word.length > 3 && word.endsWith("s") && !word.endsWith("ss") ? word.slice(0, -1) : word;
}

function wordsOf(text: string): string[] {
  return text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
}

/** Long enough to be a subject: three characters, or two with a digit or outside ASCII. */
function isSubjectWord(word: string): boolean {
  if (COMMON_WORDS.has(word)) return false;
  return word.length >= 3 || (word.length === 2 && /[^a-z]/.test(word));
}

/** The words of a message that say what it is about: distinct, in order, letters and digits only. */
export function memorySubjectWords(message: string): string[] {
  return [...new Set(wordsOf(message).filter(isSubjectWord).map(normalizeWord))].slice(0, MEMORY_WORD_MATCH_MAX_WORDS);
}

/** The share of `subjectWords` that `content` contains as whole words, 0–1. */
export function memoryWordMatch(subjectWords: readonly string[], content: string): number {
  if (subjectWords.length === 0) return 0;
  const present = new Set(wordsOf(content).map(normalizeWord));
  return subjectWords.filter((word) => present.has(word)).length / subjectWords.length;
}

/** Whether a memory may be recalled at all, before anything is ranked. */
export function isMemoryRecallable(semantic: number, wordMatch: number, floor: number): boolean {
  if (semantic >= floor) return true;
  return wordMatch >= MEMORY_WORD_MATCH_MINIMUM && semantic >= floor - MEMORY_WORD_MATCH_FLOOR_RELIEF;
}
