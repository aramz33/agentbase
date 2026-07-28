#!/usr/bin/env node
import { Command } from "commander";
import { VERSION } from "@agentbase/core";
import { registerCommands } from "./commands/index.js";

const program = new Command();

program
  .name("agentbase")
  .description(
    "Mirror your Claude agent config across devices — skills, plugins, MCP, hooks.",
  )
  .version(VERSION);

registerCommands(program);

program.parseAsync(process.argv);
