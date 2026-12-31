import { hostProblem, type Config } from "./config.js";
import type { HostCandidate } from "./host-detect.js";

/**
 * The questions `scripts/install.sh` asks about who App Toolchest serves and at
 * which address. Every answer has a flag of the script, which it prints, so the
 * same install can be made again without questions.
 */

export type WizardChoice =
  | { kind: "localhost" }
  | { kind: "network"; host: string; appAddresses: Config["appAddresses"] };

/** How the install is set up now. Empty for a new one. */
export interface CurrentSetup {
  host?: string | undefined;
  appAddresses?: Config["appAddresses"];
  tls?: Config["tls"];
}

export interface WizardIo {
  say(text: string): void;
  /** The line typed after `prompt`, or null if there is no more input. */
  ask(prompt: string): Promise<string | null>;
  findHosts(): Promise<HostCandidate[]>;
  hostLeadsElsewhere(host: string): Promise<string | null>;
}

interface Option<T> {
  value: T;
  label: string;
  detail: string;
}

export class WizardCancelled extends Error {
  constructor() {
    super("Cancelled.");
  }
}

async function answer(io: WizardIo, prompt: string): Promise<string> {
  const line = await io.ask(prompt);
  if (line === null) throw new WizardCancelled();
  return line.trim();
}

/** A numbered question. Without a default, Enter asks again. */
async function choose<T>(io: WizardIo, question: string, options: Option<T>[], byDefault?: number): Promise<T> {
  io.say(`\n${question}`);
  for (const [i, o] of options.entries()) io.say(`  ${i + 1}) ${o.label}\n     ${o.detail}`);
  const numbers = options.length > 1 ? `1-${options.length}` : "1";
  const prompt = `Choose ${numbers}${byDefault === undefined ? "" : ` [${byDefault + 1}]`}: `;
  for (;;) {
    const typed = await answer(io, prompt);
    const index = typed === "" ? byDefault : /^\d+$/.test(typed) ? Number(typed) - 1 : undefined;
    const picked = index === undefined ? undefined : options[index];
    if (picked) return picked.value;
    io.say(`Type a number from ${numbers}.`);
  }
}

async function confirm(io: WizardIo, question: string): Promise<boolean> {
  for (;;) {
    const typed = (await answer(io, `${question} [Y/n] `)).toLowerCase();
    if (["", "y", "yes"].includes(typed)) return true;
    if (["n", "no"].includes(typed)) return false;
  }
}

/** Ask for a host until one is usable. Enter takes `byDefault`, if there is one. */
async function typeHost(io: WizardIo, appAddresses: Config["appAddresses"], byDefault?: string): Promise<string> {
  for (;;) {
    const typed = (await answer(io, `Host${byDefault ? ` [${byDefault}]` : ""}: `)).toLowerCase() || byDefault;
    if (!typed) continue;
    const problem = hostProblem(typed, appAddresses);
    if (!problem) return typed;
    io.say(`"${typed}" ${problem}.`);
  }
}

async function hostForPorts(io: WizardIo, current: CurrentSetup): Promise<string> {
  io.say("\nLooking for addresses other devices can reach this computer at…");
  const found = await io.findHosts();
  const host = current.host;
  // One the owner gave by hand, which still works.
  if (host && !found.some((c) => c.host === host) && !hostProblem(host, "port") && !(await io.hostLeadsElsewhere(host))) {
    found.unshift({ kind: "current", host, caveat: "The one you set up." });
  }
  const options: Option<string | null>[] = found.map((c) => ({
    value: c.host,
    label: c.host === host ? `${c.host} (in use now)` : c.host,
    detail: c.caveat,
  }));
  options.push({ value: null, label: "Something else", detail: "A name or IPv4 address that you type." });
  const inUse = found.findIndex((c) => c.host === host);
  const picked = await choose(io, "Which address should other devices use?", options, inUse === -1 ? 0 : inUse);
  return picked ?? typeHost(io, "port");
}

async function hostForNames(io: WizardIo, current: CurrentSetup): Promise<string> {
  io.say(`
Which name should this computer have? Your router or DNS server has to send it,
and every name under it, to this computer (a wildcard entry). For example
toolchest.home.arpa. See https://tmac1973.github.io/app-toolchest/network#set-up-dns`);
  const usable = current.host && !hostProblem(current.host, "subdomain") ? current.host : undefined;
  return typeHost(io, "subdomain", usable);
}

/** The flags of scripts/install.sh that make the same choice. */
export function flagsFor(choice: WizardChoice): string {
  if (choice.kind === "localhost") return "--localhost";
  return `--network ${choice.host} ${choice.appAddresses === "port" ? "--ports" : "--subdomains"}`;
}

async function ask(io: WizardIo, current: CurrentSetup): Promise<WizardChoice> {
  const network = await choose(
    io,
    "Who will use App Toolchest?",
    [
      { value: false, label: "Only this computer", detail: "At http://localhost. Nothing else to set up." },
      { value: true, label: "Other devices on my network too", detail: "Over HTTPS. Each device trusts a certificate once." },
    ],
    current.host ? 1 : 0,
  );
  if (!network) return { kind: "localhost" };

  const modes: Option<Config["appAddresses"]>[] = [
    {
      value: "subdomain",
      label: "A name for each app, such as shop.toolchest.home.arpa",
      detail: "Needs a wildcard DNS entry that you add yourself. Keeps apps further apart.",
    },
  ];
  // A proxy would have to forward a whole range of ports.
  if (current.tls !== "proxy") {
    modes.push({
      value: "port",
      label: "A port for each app, such as 192.168.1.20:9000",
      detail: "No DNS setup. Apps share cookies: only for people who trust each other's apps.",
    });
  }
  const now = current.host ? modes.findIndex((m) => m.value === current.appAddresses) : -1;
  // No default for a new install: the two differ in what has to be set up and how far apps are kept apart.
  const appAddresses = await choose(io, "How should apps be told apart?", modes, now === -1 ? undefined : now);
  const host = appAddresses === "port" ? await hostForPorts(io, current) : await hostForNames(io, current);
  return { kind: "network", host, appAddresses };
}

/** Ask everything, show what it comes to, and start over until the owner agrees. */
export async function runWizard(io: WizardIo, current: CurrentSetup = {}): Promise<WizardChoice> {
  for (;;) {
    const choice = await ask(io, current);
    io.say(
      choice.kind === "localhost"
        ? "\nApp Toolchest will serve this computer only."
        : `\nApp Toolchest will serve your network at ${choice.host}, with a ${choice.appAddresses === "port" ? "port" : "name"} for each app.`,
    );
    const changed =
      current.host !== undefined &&
      (choice.kind === "localhost" || choice.host !== current.host || choice.appAddresses !== current.appAddresses);
    if (changed) {
      io.say("This changes addresses in use now. Apps and data stay, but anything that has an old address needs the new one,");
      io.say("and if the host changes, everyone signs in again.");
    }
    io.say(`Without questions, this is: scripts/install.sh ${flagsFor(choice)}`);
    if (await confirm(io, "Go ahead?")) return choice;
    io.say("\nStarting over. Press Ctrl-C to stop.");
  }
}
