import { describe, expect, it } from "vitest";
import { helpersRequested, taskTreeOrchestrationRequested } from "./approval-orchestration.js";

describe("a message that asks for helpers", () => {
  it.each([
    "Use a team of three. Designer: decide the format of a coupon. Builder: write src/coupons.js.",
    "Now let the team build and test it.",
    "1 whole number. 2 before the discount, >=. Now let the team build and test it.",
    "Work with a team of four helpers at the same time: one writes tests for src/prices.js",
    "please use five agents to compare these laptops",
    "I want to buy a laptop. Have 5 agents look at one each and tell me which is best.",
    "create me a game like gta. use socit to fan out 1000s of agents",
    "use thirty agents, one per file, and tell me what each file does",
    "Split this between two agents and compare their answers",
    "do this with several independent agents",
    "Launch a swarm to go through all notes",
    "Can you use five agents to compare these phones?",
    "Hey, could you have a team of three go through the logs and find the slow request?",
    "Use helpers for this",
    "Let your helpers do the tests",
    "Spin up five agents to compare these laptops",
    "Make a team of three for this",
    "Five agents please: one per laptop.",
    "3 agents, one for each file",
    "I'd like five agents on this.",
    "Could we use five agents for this?",
    "use multi agents for this",
    "do it in parallel with agents",
    "Let two of your agents check it",
    "Don't touch the lockfile. Use four helpers for the rest.",
    "Use a team of three, and do not change package.json",
  ])("%s", (message) => {
    expect(helpersRequested(message)).toBe(true);
  });

  it.each([
    ["German", "Nimm fünf Agenten und vergleiche die Laptops."],
    ["Dutch", "Gebruik vijf agents om de laptops te vergelijken."],
    ["French", "Utilise cinq agents pour comparer ces ordinateurs."],
    ["Spanish", "Usa cinco agentes para comparar los portátiles."],
    ["Portuguese", "Use cinco agentes para comparar os notebooks."],
    ["Italian", "Usa cinque agenti per confrontare i portatili."],
    ["Polish", "Użyj pięciu agentów, żeby porównać laptopy."],
    ["Russian", "Используй пять агентов, чтобы сравнить ноутбуки."],
    ["Turkish", "5 ajan kullan ve dizüstüleri karşılaştır."],
    ["Indonesian", "Gunakan lima agen untuk membandingkan laptop."],
    ["Vietnamese", "Hãy dùng 5 tác nhân để so sánh các máy tính."],
    ["Hindi", "पाँच एजेंट लगाओ और लैपटॉप की तुलना करो।"],
    ["Hindi in Latin letters", "5 agents lagao aur laptops compare karo"],
    ["Bengali", "পাঁচটি এজেন্ট ব্যবহার করে ল্যাপটপ তুলনা করো।"],
    ["Urdu", "پانچ ایجنٹ لگاؤ اور لیپ ٹاپ کا موازنہ کرو"],
    ["Arabic", "استخدم خمسة وكلاء لمقارنة الحواسيب"],
    ["Chinese", "用五个代理比较这些笔记本电脑。"],
    ["Japanese", "エージェントを5つ使ってノートパソコンを比べて。"],
    ["Korean", "에이전트 다섯 개를 써서 노트북을 비교해 줘."],
    ["Thai", "ใช้เอเจนต์ห้าตัวเปรียบเทียบโน้ตบุ๊ก"],
  ])("in %s: %s", (_language, message) => {
    expect(helpersRequested(message)).toBe(true);
  });

  it.each([
    // It is ruled out.
    "Do this without a team.",
    "no team, write it yourself",
    "Don't use agents for this, just fix the test.",
    "Do not do the following:\n- use five agents\n- edit package.json",
    "I never want you to launch a swarm",
    "Keine Agenten nehmen, mach es selbst.",
    "N'utilise pas d'agents.",
    "No uses agentes para esto.",
    "Не используй агентов.",
    "एजेंट मत लगाओ",
    "agents mat lagao, khud karo",
    "لا تستخدم وكلاء",
    "不要用五个代理",
    "エージェントは使わないで",
    "에이전트를 쓰지 말고 직접 해 줘",
    // A question about helpers.
    "How many agents can you use?",
    "Can you use a team?",
    "What does the team of agents do?",
    "¿Puedes usar agentes?",
    "एजेंट से क्या होता है?",
    // Other people, and things in a program.
    "Write a mail to my team about the release.",
    "Let the team know that the build is red",
    "We are a team of four developers and need a rota.",
    "Set up a team page with a photo of everyone",
    "Add two helpers to utils.ts",
    "Use two helpers from src/dates.ts",
    "Update the agents table and its migration",
    "Fix the user agent parser",
    "Use agents.yaml for the names",
    "Run the agent tests",
    "запусти команду npm test",
    "用代理访问这个网站",
    "Refactor the worker pool",
    "Write about the USA team at the Olympics.",
    "The MIT team wrote this, add their licence header.",
    "I met the team yesterday, write up these notes.",
    "Each team starts with 100 points, build the game.",
    "Write a story with five agents who rob a bank.",
    "I work with a team of nurses. Make a rota for March.",
    "Book a meeting with the team at 3.",
    "Build a CRM with agents and customers.",
    "Get me three travel agents in Delhi with their prices.",
    "I have three agents at work who never answer. Write a mail to them.",
    "Get the team to agree on a name: write five ideas",
    "We work as a team. Write our values in three lines.",
    "Use the society letterhead for this notice",
    "Let the team at work choose a colour: make a poll",
    "Ich arbeite mit einem Team an einer App, schreib eine Beschreibung.",
    "Prepara una reunión con el equipo de ventas para el lunes.",
    "टीम को एक मेल लिखो",
    "team ko mail likho aur unke liye page banao",
    "請给團隊寫一封郵件，請用中文",
    "チームに送るメールを書いて",
    "팀에게 보낼 메일을 써 줘",
    "เขียนอีเมลให้ทีม",
    "Напиши письмо команде из отдела продаж",
    "Refactor the date code to use helpers.",
    "Use helpers to avoid the duplicated code.",
    "Let helpers return promises.",
    "Make this work with multiple agents.",
    "Write a tutorial on how to use multiple agents.",
    "The test fails when I start 5 agents, fix it.",
    "Create two agents for our customer support bot in LangGraph.",
    "Build an app where users launch a swarm of agents.",
    "Create a team that users can join.",
    "Make a team for this user in the database seed.",
    "Set up a team to test the invite flow in the app.",
    "Create a team and add three members to it.",
    "Get a team by its id.",
    "I want five agents on my support plan, how do I book them",
    "Make 100 agents walk through the maze in the game.",
    "Create three helpers: date, money and name.",
    "Spawn three agents in the test and kill one.",
    "Launch agents on the cluster with kubectl.",
    "Use agents that learn by Q learning in the notebook.",
    "Use helpers instead of copying the code",
    "Refactor this to use helpers and shorter functions",
    "Use some helpers for the date maths, not a library",
    "Write a function that will spawn five agents",
    "Explain how to use agents in LangChain",
    "Fix the bug where we use two agents and the second one hangs",
    "Launch agents table migration on staging",
    "docker swarm: start a swarm and join two nodes",
    "Create a team and a channel in Slack with the API",
    'Translate: "Use five agents to compare the laptops."',
    'Translate this:\n"Use five agents to compare the laptops."',
    "Nutze ein Team-Foto als Hintergrund.",
    "Escribe sobre dos agentes con tres casos.",
    "给我们的三个代理写一封邮件",
    "Create three agents: a planner, a coder and a tester.",
    // Behind a comma a list goes on, not the request.
    "Use 2 agents, 3 customers and 5 tickets as test data.",
    "use two agents, one buyer and one seller, in the story",
    "Use five agents, each with 100 dollars, in the market simulation",
    "Nimm 2 Agenten, 3 Kunden und 5 Tickets als Testdaten.",
    "Use two helpers, formatDate and formatMoney, instead of the long function",
    "Please use helpers for this instead of copying it",
    // A team that somebody lets do something is mostly people.
    "Let the team review it tomorrow, write the mail for that.",
    "Have a team build the stage for the wedding, make me a time plan.",
    "Let your team do the dishes, says my mother.",
    // Nothing about helpers at all.
    "add a CONTRIBUTING file and review it",
    "",
  ])("not: %s", (message) => {
    expect(helpersRequested(message)).toBe(false);
  });

  it("not a long message: most of it was written somewhere else", () => {
    const pasted = `${"A line of a log that somebody pasted here.\n".repeat(60)}Use ten agents.`;
    expect(helpersRequested(pasted)).toBe(false);
  });

  it("changes nothing about how a message is worked on", () => {
    const route = { routeMode: "direct", source: "classifier" } as const;
    expect(taskTreeOrchestrationRequested({ route, text: "please use five agents" })).toBe(false);
  });

  it("is read within a moment, whatever stands in the message", () => {
    const from = performance.now();
    for (const piece of [
      "use ",
      "use a team of ",
      "agents ",
      "with 5 ",
      "a a a ",
      "用",
      "लगा",
      "?!. ",
    ])
      helpersRequested(piece.repeat(Math.floor(1_500 / piece.length)));
    expect(performance.now() - from).toBeLessThan(400);
  });
});
