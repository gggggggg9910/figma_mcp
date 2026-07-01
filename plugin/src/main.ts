// Plugin core — entry point, UI bootstrap, and request dispatch.

import { handleReadRequest } from "./read-handlers";
import { handleWriteRequest } from "./write-handlers";

const sendStatus = () => {
  figma.ui.postMessage({
    type: "plugin-status",
    payload: {
      fileName: figma.root.name,
      pageName: figma.currentPage.name,
      selectionCount: figma.currentPage.selection.length,
    },
  });
};

const handleRequest = async (request: any) => {
  try {
    const result =
      (await handleReadRequest(request)) ?? (await handleWriteRequest(request));
    if (result === null)
      throw new Error(`Unknown request type: ${request.type}`);
    return result;
  } catch (error) {
    return {
      type: request.type,
      requestId: request.requestId,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

type QueuedRequest = { payload: any; channel?: string };
const mainRequestQueue: QueuedRequest[] = [];
let mainRequestProcessing = false;

const postRequestResponse = (item: QueuedRequest, response: any) => {
  const outbound = { ...response, channel: item.channel };
  try {
    figma.ui.postMessage(outbound);
  } catch (err) {
    figma.ui.postMessage({
      type: response.type,
      requestId: response.requestId,
      channel: item.channel,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};

const processMainRequestQueue = () => {
  if (mainRequestProcessing || mainRequestQueue.length === 0) return;
  mainRequestProcessing = true;
  const item = mainRequestQueue.shift()!;
  handleRequest(item.payload)
    .then((response) => postRequestResponse(item, response))
    .catch((error) =>
      postRequestResponse(item, {
        type: item.payload.type,
        requestId: item.payload.requestId,
        error: error instanceof Error ? error.message : String(error),
      }),
    )
    .finally(() => {
      mainRequestProcessing = false;
    });
};

setInterval(processMainRequestQueue, 100);

figma.showUI(__html__, { width: 320, height: 230 });
sendStatus();

figma.on("selectionchange", () => {
  sendStatus();
});

figma.on("currentpagechange", () => {
  sendStatus();
});

figma.ui.onmessage = async (message) => {
  if (message.type === "ui-ready") {
    sendStatus();
    return;
  }
  if (message.type === "get_ws_config") {
    const config = await figma.clientStorage.getAsync("ws_config");
    figma.ui.postMessage({
      type: "ws_config",
      host: config && config.host ? config.host : "127.0.0.1",
      port: config && config.port ? config.port : "1994",
    });
    return;
  }
  if (message.type === "save_ws_config") {
    await figma.clientStorage.setAsync("ws_config", {
      host: message.host,
      port: message.port,
    });
    return;
  }
  if (message.type === "server-request") {
    mainRequestQueue.push({ payload: message.payload, channel: message.channel });
    return;
  }
};
