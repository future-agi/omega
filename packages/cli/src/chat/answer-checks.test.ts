import { describe, expect, it } from "vitest";
import { answerChecksFor } from "./answer-checks.js";

const ordinary = (task: string) =>
  answerChecksFor({ task, benchmark: false, configured: undefined, env: {} });

describe("answer checks", () => {
  it("does not check the answer to an ordinary question", () => {
    for (const task of [
      "how many?",
      "how many days are in a leap year?",
      "how much is 12 times 12?",
      "which year did the berlin wall fall?",
      "what is 17% of 240?",
      "calculate a 15% tip on 80 dollars",
      "what is the difference between tcp and udp?",
      "what is the average height of a man?",
      "count the files here",
      "how many lines does each file here have?",
      "is it 3 or 4?",
      "how many people work with python?",
      "how many ways can i run a script?",
      "check the logs, how many errors are there?",
      "how many days does it take to verify an account?",
      "how many sources does the river have?",
      "what is the exact speed of light?",
      "Prove that the sum of two even numbers is even.",
      "Can you prove in a few lines that the sum of two even numbers is even?",
      "What date is 2026-12-25, and how many days are left until 2027-01-01? Please calculate carefully.",
      "what is the difference between 3/4 and 2/3?",
      "how many languages can you write code in?",
      "we have two sources of truth, how many should we keep?",
      "run the script and tell me how many warnings it prints",
      "write a script that counts how many users signed up",
      "how many steps are there to sign up and verify my email?",
      "how do i calculate the difference between two dates in javascript?",
      "how do I count how many times a word appears in a string in python?",
      "how to calculate the average of a list in python",
      "how to count how many rows a table has in python?",
      "is there a way to calculate how many days are between two dates with javascript?",
      "in excel how do i count how many cells are exactly 5",
      "how do i read a csv file and calculate the average of a column with python?",
      "write a function that returns the average of a list",
    ])
      expect(ordinary(task), task).toBe("off");
  });

  it("checks the answer when the person asks for a computed or checked result in so many words", () => {
    for (const task of [
      "What is the sum of the first 20 primes? Use code.",
      "how many primes are below 1000? run a script",
      "count the lines of every file with python",
      "count exactly how many rows sales.csv has",
      "Compute the exact sum of the amount column in sales.csv",
      "how many users signed up? double-check it",
      "can you verify how many rows the table has",
      "how many moons does saturn have? confirm with a second source",
      "what is the median? check your answer",
    ])
      expect(ordinary(task), task).toBe("asked");
  });

  it("follows the project's own setting for every turn", () => {
    const task = "how many?";
    expect(answerChecksFor({ task, benchmark: false, configured: true, env: {} })).toBe("asked");
    expect(
      answerChecksFor({ task: "how many? use code", benchmark: false, configured: false, env: {} }),
    ).toBe("off");
  });

  it("stays on for a benchmark and for each environment variable that asks for a check", () => {
    const task = "how many?";
    expect(answerChecksFor({ task, benchmark: true, configured: false, env: {} })).toBe("measured");
    for (const env of [
      { OMEGA_CHAT_ANSWER_CHECKS: "on" },
      { OMEGA_VERIFIED_RETRY: "1" },
      { OMEGA_CANDIDATE_VERIFY: "1" },
    ]) {
      expect(
        answerChecksFor({ task, benchmark: false, configured: undefined, env }),
        JSON.stringify(env),
      ).toBe("measured");
    }
    expect(
      answerChecksFor({
        task: "how many? use code",
        benchmark: false,
        configured: true,
        env: { OMEGA_CHAT_ANSWER_CHECKS: "off" },
      }),
    ).toBe("off");
  });
});
