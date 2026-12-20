#!/usr/bin/env node
import { main } from "@dholliday3/open-memory-cli";

process.exitCode = await main(process.argv.slice(2));
