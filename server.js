import express from "express";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { io as createSocket } from "socket.io-client";
import { neon } from "@neondatabase/serverless";
import newLaunchesHandler from "./api/new-launches.js";
import tokenLifecycleHandler from "./api/token-lifecycle.js";
import setupHeliusWebhookHandler from "./api/setup-helius-webhook.js";
import narrativePostHandler from "./api/narrative-post.js";
import launchlabDevnetHandler from "./api/launchlab-devnet.js";
import launchlabDevnetPrepareHandler from "./api/launchlab-devnet-prepare.js";
import launchlabDevnetPlatformPrepareHandler from "./api/launchlab-devnet-platform-prepare.js";
import tokenMetadataUploadHandler from "./api/token-metadata-upload.js";
import latestTokenMetadataHandler from "./api/token-metadata-latest.js";

