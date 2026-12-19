import fs from "node:fs";
import path from "node:path";
import { Client, EmbedBuilder, Message, TextChannel, codeBlock } from "discord.js";
import { defaultConfig } from "@/config";
import { execCommand } from "@/utils/execCommand";
import { Logger } from "@/utils/logger";
import { isRemote, remoteResolveDir } from "@/utils/remote";
import { getActiveSession, startSession, type SessionExitInfo } from "@/utils/session";

let sessionOutputMessage: Message | null = null;
let pendingSessionScreen: string | null = null;
let sessionScreenTimer: ReturnType<typeof setTimeout> | null = null;
let sessionScreenFlush: Promise<void> | null = null;

function renderSessionEmbed(screen: string): EmbedBuilder {
  const safeScreen = (screen || "No output yet.").replace(/```/g, "``\u200b`");
  return new EmbedBuilder() // prettier
    .setColor("#4f545c")
    .setTitle("🖥️ Interactive session")
    .setDescription(codeBlock(safeScreen))
    .setFooter({ text: "Send input as a message · !keys ctrl+c · !send <text> · !screen · !exit" });
}

async function updateSessionOutput(client: Client): Promise<void> {
  if (sessionScreenFlush) {
    await sessionScreenFlush;
    if (sessionScreenTimer) {
      clearTimeout(sessionScreenTimer);
      sessionScreenTimer = null;
    }
    if (pendingSessionScreen === null) return;
  }

  const screen = pendingSessionScreen;
  pendingSessionScreen = null;
  if (screen === null) return;

  sessionScreenFlush = (async () => {
    const embed = renderSessionEmbed(screen);
    try {
      if (sessionOutputMessage && sessionOutputMessage.editable) {
        await sessionOutputMessage.edit({ embeds: [embed] });
      } else {
        const channel = client.channels.cache.get(defaultConfig.channel) as TextChannel | undefined;
        if (channel) sessionOutputMessage = await channel.send({ embeds: [embed] });
      }
    } catch (error) {
      Logger("error", `Error updating session output: ${error}`);
    }
  })();

  try {
    await sessionScreenFlush;
  } finally {
    sessionScreenFlush = null;
    if (pendingSessionScreen !== null) scheduleSessionOutput(client);
  }
}

function scheduleSessionOutput(client: Client): void {
  if (sessionScreenTimer || sessionScreenFlush) return;
  sessionScreenTimer = setTimeout(() => {
    sessionScreenTimer = null;
    void updateSessionOutput(client);
  }, 900);
}

function queueSessionOutput(client: Client, snapshot: string): void {
  pendingSessionScreen = snapshot;
  scheduleSessionOutput(client);
}

async function finishSessionOutput(client: Client, info: SessionExitInfo): Promise<void> {
  if (sessionScreenTimer) {
    clearTimeout(sessionScreenTimer);
    sessionScreenTimer = null;
  }
  if (sessionScreenFlush) await sessionScreenFlush;
  if (pendingSessionScreen !== null) await updateSessionOutput(client);

  const channel = client.channels.cache.get(defaultConfig.channel) as TextChannel | undefined;
  const status = info.signal ? `signal ${info.signal}` : `exit code ${info.code ?? "?"}`;
  const embed = new EmbedBuilder() // prettier
    .setColor(defaultConfig.embedColor)
    .setDescription(`${defaultConfig.emojis.error} **Interactive session ended** (${status})`);
  try {
    if (channel) await channel.send({ embeds: [embed] });
  } catch (error) {
    Logger("error", `Error sending session exit message: ${error}`);
  }
  sessionOutputMessage = null;
}

export async function messageCreate(client: Client, message: Message): Promise<void | Message<boolean>> {
  try {
    if (message.author.bot) return;
    if (!(message.channel instanceof TextChannel)) return;
    if (message.channel.id !== defaultConfig.channel) return;
    if (!defaultConfig.owners.includes(message.author.id)) return;
    if (!message.content) return;

    const [command, ...args] = message.content.split(" ");
    const activeSession = getActiveSession();

    if (activeSession) {
      if (command === "!exit" || command === "!disconnect") {
        activeSession.stop();
        return;
      }

      if (command === "!keys" || command === "!key") {
        const keys = args.join(" ");
        if (!keys) {
          const usage = new EmbedBuilder() // prettier
            .setDescription(`${defaultConfig.emojis.error} **Usage: \`!keys ctrl+c\`**`)
            .setColor(defaultConfig.embedColor);
          return message.reply({ embeds: [usage] });
        }

        const result = activeSession.sendKeys(keys);
        if (result.unknown.length > 0) {
          const unknownEmbed = new EmbedBuilder() // prettier
            .setDescription(`${defaultConfig.emojis.error} **Unknown key(s): \`${result.unknown.join(", ")}\`**`)
            .setColor(defaultConfig.embedColor);
          return message.reply({ embeds: [unknownEmbed] });
        }
        return;
      }

      if (command === "!screen") {
        activeSession.refresh();
        return;
      }

      if (command === "!send") {
        const rawText = message.content.slice("!send".length).replace(/^ /, "");
        if (!rawText) return;
        activeSession.sendLine(rawText);
        return;
      }

      if (command === "!session" || command === "!connect") {
        const already = new EmbedBuilder() // prettier
          .setDescription(`${defaultConfig.emojis.error} **An interactive session is already running**`)
          .setColor(defaultConfig.embedColor);
        return message.reply({ embeds: [already] });
      }

      activeSession.sendLine(message.content);
      return;
    }

    if (command === "!session" || command === "!connect") {
      const requested = args.join(" ").trim();
      let sessionCwd = defaultConfig.cwd;

      if (requested) {
        if (isRemote) {
          const result = await remoteResolveDir(defaultConfig.cwd, requested);
          if (!result.ok) {
            const error = new EmbedBuilder() // prettier
              .setDescription(`${defaultConfig.emojis.error} **Directory does not exist**`)
              .setColor(defaultConfig.embedColor);
            return message.reply({ embeds: [error] });
          }
          sessionCwd = result.path;
        } else {
          const resolvedPath = path.resolve(defaultConfig.cwd, requested);
          if (!fs.existsSync(resolvedPath)) {
            const error = new EmbedBuilder() // prettier
              .setDescription(`${defaultConfig.emojis.error} **Directory does not exist**`)
              .setColor(defaultConfig.embedColor);
            return message.reply({ embeds: [error] });
          }
          sessionCwd = resolvedPath;
        }
      }

      const wait = new EmbedBuilder() // prettier
        .setDescription(`${defaultConfig.emojis.loading} **Starting interactive session...**`)
        .setColor(defaultConfig.embedColor);
      sessionOutputMessage = await message.reply({ embeds: [wait] });

      try {
        startSession(sessionCwd, {
          onUpdate: (snapshot) => queueSessionOutput(client, snapshot),
          onExit: (info) => {
            void finishSessionOutput(client, info);
          },
        });
      } catch (error) {
        sessionOutputMessage = null;
        Logger("error", `Error starting interactive session: ${error}`);
        const errorEmbed = new EmbedBuilder() // prettier
          .setDescription(`${defaultConfig.emojis.error} **Failed to start interactive session**`)
          .setColor(defaultConfig.embedColor);
        return message.reply({ embeds: [errorEmbed] });
      }

      const started = new EmbedBuilder() // prettier
        .setColor(defaultConfig.embedColor)
        .setDescription(
          `${defaultConfig.emojis.change} **Interactive session started** in \`${sessionCwd}\`\n` +
            "Send a message to type it into the session.\n" +
            "`!keys ctrl+c` · `!keys up` · `!send <text>` · `!screen` · `!exit`"
        );
      return message.reply({ embeds: [started] });
    }

    if (command === "cd") {
      const newCWD = args.join(" ");
      if (!newCWD) return;

      let resolvedPath: string;
      if (isRemote) {
        const result = await remoteResolveDir(defaultConfig.cwd, newCWD);
        if (!result.ok) {
          const error = new EmbedBuilder() // prettier
            .setDescription(`${defaultConfig.emojis.error} **Directory does not exist**`)
            .setColor(defaultConfig.embedColor);
          return message.reply({ embeds: [error] });
        }
        resolvedPath = result.path;
      } else {
        resolvedPath = path.resolve(defaultConfig.cwd, newCWD);
        if (!fs.existsSync(resolvedPath)) {
          const error = new EmbedBuilder() // prettier
            .setDescription(`${defaultConfig.emojis.error} **Directory does not exist**`)
            .setColor(defaultConfig.embedColor);
          return message.reply({ embeds: [error] });
        }
      }

      try {
        if (!isRemote) process.chdir(resolvedPath);
        if (defaultConfig.debugger.changeDir) Logger("event", `Changed directory from ${defaultConfig.cwd} to ${resolvedPath}`);

        const changedDirectory = new EmbedBuilder() // prettier
          .setDescription(`${defaultConfig.emojis.change} **Changed directory from \`${defaultConfig.cwd}\` to \`${resolvedPath}\`**`)
          .setColor(defaultConfig.embedColor);

        defaultConfig.cwd = resolvedPath;
        return message.reply({ embeds: [changedDirectory] });
      } catch (error) {
        if (defaultConfig.debugger.changeDir) Logger("error", `Error changing directory: ${error}`);
        const errorEmbed = new EmbedBuilder() // prettier
          .setDescription(`${defaultConfig.emojis.error} **Error changing directory**`)
          .setColor(defaultConfig.embedColor);

        return message.reply({ embeds: [errorEmbed] });
      }
    }

    const wait = new EmbedBuilder() // prettier
      .setDescription(`${defaultConfig.emojis.loading} **Waiting for server response...**`)
      .setColor(defaultConfig.embedColor);

    const waitMessage = await message.reply({ embeds: [wait] });

    await execCommand(client, message.content, waitMessage);
  } catch (error) {
    Logger("error", `Error executing command: ${error}`);
  }
}
