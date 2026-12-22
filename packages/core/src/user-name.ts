// ---------------------------------------------------------------------------
// The user's own name, stated or asked for in Hindi or Hinglish.
//
// The English rules of the learning contract already accept "My name is …".
// This contract adds the same statement as it is said in Hindi, and turns the
// question about it into the words the stored memory is found by:
//
//   "mera naam Sirish hai"   →  the name, "Sirish"
//   "mera naam kya hai"      →  searched for as "What is my name?"
//
// Both match the WHOLE message, never a part of it, so nothing can ride along.
// Everything the learning contract refuses is still refused there first.
//
// Pure: no I/O, no clock, no randomness.
// ---------------------------------------------------------------------------

const MY_NAME = "(?:mera|मेरा)\\s+(?:(?:poora|pura|पूरा)\\s+)?(?:naam|nam|नाम)";
const NAME_WORD = "\\p{L}[\\p{L}\\p{M}'.-]*";
/** "remember (that)", before or after the statement. */
const REMEMBER = "(?:yaad\\s+rakh(?:na|o|iye|iyega|lo)|याद\\s+रख(?:ना|ो|िए|िये|िएगा|लो))";

const STATED_NAME = new RegExp(
  `^(?:${REMEMBER}\\s*,?\\s*(?:(?:ki|कि)\\s+)?)?${MY_NAME}\\s+(${NAME_WORD}(?:\\s+${NAME_WORD}){0,3})\\s+(?:hai|he|h|है)` +
    `(?:\\s*[,.।]?\\s*(?:(?:ise|isko|yeh|ye|इसे|यह)\\s+)?${REMEMBER})?$`,
  "iu"
);

/** Words that make "mera naam … hai" a question, a denial or a remark, not a name. */
const NOT_A_NAME: ReadonlySet<string> = new Set(
  `kya kyu kyun kaun kaunsa konsa kaisa nahi nahin na mat pata yaad galat sahi bada lamba chhota chota acha accha achha
   wahi yahi woh wo yeh ye same alag bhi hi me mein main par pe se ko ka ki ke sab sabko sabse list likha liya aaya gaya save
   क्या क्यों कौन कौनसा कैसा नहीं न ना मत पता याद गलत ग़लत सही बड़ा लंबा छोटा अच्छा वही यही वह वो यह ये अलग भी ही में मैं पर से को का की के सब सबको सबसे लिखा लिया आया गया`
    .normalize("NFC")
    .split(/\s+/)
);

function tidy(message: string): string {
  return message
    .normalize("NFC")
    .replace(/[‘’ʼ]/g, "'")
    .replace(/\s+/g, " ")
    .trim();
}

/** The name in a message that says, in Hindi or Hinglish, only what the user is called; as they wrote it. */
export function statedUserName(message: string): string | null {
  const name = STATED_NAME.exec(tidy(message).replace(/[\s.!।]+$/u, ""))?.[1];
  if (!name || name.toLowerCase().split(" ").some((word) => NOT_A_NAME.has(word))) return null;
  return name;
}

/** The words a question about the user's own name may be made of; one of ASKING must be among them. */
const ASKING: ReadonlySet<string> = new Set("kya batao bataiye bata bolo pata yaad क्या बताओ बताइए बताइये बता बोलो पता याद".normalize("NFC").split(" "));
const QUESTION_FILLER: ReadonlySet<string> = new Set(
  `mera naam nam hai h he do dijiye tumhe tumhein aapko tujhe tum aap jaante jante ho hain jarvis hey hi hello please zara ab abhi toh to poora pura
   मेरा नाम है दो दीजिए तुम्हें आपको तुझे तुम आप जानते हो हैं जार्विस ज़रा जरा अब अभी तो पूरा`.normalize("NFC").split(/\s+/)
);

/**
 * What to search the memories for. A question that asks, in Hindi or Hinglish,
 * only for the user's own name is searched in the words its memory is stored
 * in ("User's name is …"); every other message is searched as it is.
 */
export function memorySearchText(message: string): string {
  const words = tidy(message).toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? [];
  const asksOnlyForName =
    new RegExp(`(?:^|\\s)${MY_NAME}(?:\\s|$)`, "u").test(words.join(" ")) &&
    words.some((word) => ASKING.has(word)) &&
    words.every((word) => ASKING.has(word) || QUESTION_FILLER.has(word));
  return asksOnlyForName ? "What is my name?" : message;
}
