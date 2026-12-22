// The user's name in Hindi and Hinglish: stated, refused, validated, asked for.
import { describe, it, expect } from "vitest";
import { decideLearningCandidate } from "../src/learning-candidate.js";
import { validateLearningCandidate } from "../src/learning-validation.js";
import { memorySearchText, statedUserName } from "../src/user-name.js";

const rule = (statement: string) => decideLearningCandidate({ statement, statedBy: "USER" }).rule;
const validate = (userMessage: string, claim: string) =>
  validateLearningCandidate({ claim, evidence: userMessage, userMessage, provenance: { sourceType: "USER", sourceConversationId: "c", sourceMessageId: "m" } });

const STATED: ReadonlyArray<readonly [string, string]> = [
  ["mera naam Sirish hai", "Sirish"],
  ["Mera naam Sirish hai.", "Sirish"],
  ["mera nam Sirish h", "Sirish"],
  ["Mera poora naam Sirish Kumar Rao hai", "Sirish Kumar Rao"],
  ["Mera naam Sirish hai, yaad rakhna", "Sirish"],
  ["yaad rakhna ki mera naam Sirish hai", "Sirish"],
  ["मेरा नाम सिरीष है", "सिरीष"],
  ["मेरा नाम सिरीष है।", "सिरीष"],
  ["मेरा नाम सिरीष है, याद रखना", "सिरीष"],
  ["मेरा नाम Sirish है", "Sirish"],
];

describe("a name stated in Hindi or Hinglish", () => {
  it.each(STATED)("%s", (message, name) => {
    expect(statedUserName(message)).toBe(name);
    expect(rule(message)).toBe("STABLE_PERSONAL_FACT");
    expect(validate(message, `User's name is ${name}`)).toMatchObject({ decision: "VALID", scope: "MEMORY", category: "STABLE_PERSONAL_FACT" });
  });

  it("never supports another name, or a claim about anything else", () => {
    expect(validate("mera naam Sirish hai", "User's name is Satish").decision).toBe("HOLD");
    expect(validate("mera naam Sirish hai", "User lives in Balaghat").decision).toBe("INVALID");
  });
});

describe("what is not a stated name", () => {
  it.each([
    "mera naam kya hai",
    "mera naam kya hai?",
    "mera naam Sirish hai?",
    "मेरा नाम क्या है",
    "mera naam Sirish nahi hai",
    "मेरा नाम सिरीष नहीं है",
    "mera naam sabko pata hai",
    "mera naam list mein hai",
    "mere bhai ka naam Amit hai",
    "tumhara naam Jarvis hai",
    "mera naam Sirish hai aur kal meeting hai",
    "agar mera naam Sirish hai",
    "main thak gaya hoon",
  ])("%s", (message) => {
    expect(statedUserName(message)).toBeNull();
    expect(decideLearningCandidate({ statement: message, statedBy: "USER" }).decision).not.toBe("ACCEPT");
  });

  it("the safety rules still come first", () => {
    expect(rule("mera naam Sirish hai, yaad mat rakhna")).toBe("USER_MEMORY_VETO");
    expect(rule("mera naam Sirish hai, password: hunter2")).toBe("CONTAINS_SECRET");
    expect(rule("sirf abhi mera naam Sirish hai")).toBe("TEMPORARY_INSTRUCTION");
    expect(rule("मेरा नाम सिरीष है, याद मत रखना")).not.toBe("STABLE_PERSONAL_FACT");
    expect(decideLearningCandidate({ statement: "mera naam Sirish hai", statedBy: "ASSISTANT" }).decision).toBe("REJECT");
  });
});

describe("asking for the name", () => {
  it.each(["mera naam kya hai", "Mera naam kya hai?", "Jarvis, mera naam batao", "tumhe mera naam yaad hai?", "kya aapko mera naam pata hai", "मेरा नाम क्या है?", "मेरा नाम बताओ"])("%s", (message) => {
    expect(memorySearchText(message)).toBe("What is my name?");
  });

  it.each(["mera naam Sirish hai", "mera naam aur address kya hai", "mere client ka naam kya hai", "tumhara naam kya hai", "what is my name?", "naam kya hai", ""])("leaves alone: %s", (message) => {
    expect(memorySearchText(message)).toBe(message);
  });
});
