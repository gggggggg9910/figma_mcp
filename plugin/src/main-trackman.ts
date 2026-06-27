// Slim Figma plugin entry for Unity TrackMan export.
// Avoids the full MCP write/read bundle that triggers JSVM stack underflow in Figma Desktop.

import { handleTrackManRequest } from "./trackman";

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

const boundsOf = (node: BaseNode) => {
  if ("x" in node && "y" in node && "width" in node && "height" in node) {
    return { x: node.x, y: node.y, width: node.width, height: node.height };
  }
  return null;
};

const serializeNode = (node: BaseNode, depth: number): any => {
  if (!node || node.type === "DOCUMENT") return null;
  const result: any = {
    id: node.id,
    name: node.name,
    type: node.type,
    bounds: boundsOf(node),
  };
  if ("visible" in node && node.visible === false) result.visible = false;
  if ("opacity" in node && node.opacity !== 1) result.opacity = node.opacity;
  if ("characters" in node) result.characters = (node as TextNode).characters;
  if (depth > 0 && "children" in node) {
    result.children = [];
    for (const child of (node as ChildrenMixin).children) {
      const serialized = serializeNode(child, depth - 1);
      if (serialized) result.children.push(serialized);
    }
  } else if ("children" in node) {
    result.childCount = (node as ChildrenMixin).children.length;
  }
  return result;
};

const handleMcpReadRequest = async (request: any) => {
  switch (request.type) {
    case "get_metadata":
      return {
        type: request.type,
        requestId: request.requestId,
        data: {
          fileName: figma.root.name,
          currentPageId: figma.currentPage.id,
          currentPageName: figma.currentPage.name,
          pageCount: figma.root.children.length,
          pages: figma.root.children.map((page) => ({ id: page.id, name: page.name })),
        },
      };
    case "get_pages":
      return {
        type: request.type,
        requestId: request.requestId,
        data: {
          currentPageId: figma.currentPage.id,
          pages: figma.root.children.map((page) => ({ id: page.id, name: page.name })),
        },
      };
    case "get_viewport":
      return {
        type: request.type,
        requestId: request.requestId,
        data: {
          center: { x: figma.viewport.center.x, y: figma.viewport.center.y },
          zoom: figma.viewport.zoom,
          bounds: {
            x: figma.viewport.bounds.x,
            y: figma.viewport.bounds.y,
            width: figma.viewport.bounds.width,
            height: figma.viewport.bounds.height,
          },
        },
      };
    case "get_selection":
      return {
        type: request.type,
        requestId: request.requestId,
        data: figma.currentPage.selection
          .map((node) => serializeNode(node, 2))
          .filter(Boolean),
      };
    case "get_node": {
      const id = request.nodeIds && request.nodeIds[0];
      if (!id) throw new Error("nodeIds is required for get_node");
      const node = await figma.getNodeByIdAsync(id);
      if (!node || node.type === "DOCUMENT") throw new Error(`Node not found: ${id}`);
      return {
        type: request.type,
        requestId: request.requestId,
        data: serializeNode(node, 10),
      };
    }
    case "get_nodes_info": {
      const ids: string[] = request.nodeIds ?? [];
      if (ids.length === 0) throw new Error("nodeIds is required for get_nodes_info");
      const nodes = await Promise.all(ids.map((id: string) => figma.getNodeByIdAsync(id)));
      return {
        type: request.type,
        requestId: request.requestId,
        data: nodes
          .filter((node) => node && node.type !== "DOCUMENT")
          .map((node) => serializeNode(node as BaseNode, 10)),
      };
    }
    default:
      return null;
  }
};

const handleRequest = async (request: any) => {
  try {
    const trackManResponse = await handleTrackManRequest(request);
    if (trackManResponse) return trackManResponse;

    const mcpResponse = await handleMcpReadRequest(request);
    if (mcpResponse) return mcpResponse;

    throw new Error(`Unknown request type: ${request.type}`);
  } catch (error) {
    return {
      type: request.type,
      requestId: request.requestId,
      error: error instanceof Error ? error.message : String(error),
    };
  }
};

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
    const response = await handleRequest(message.payload);
    const responseWithChannel = {
      ...response,
      channel: message.channel,
    };
    try {
      figma.ui.postMessage(responseWithChannel);
    } catch (err) {
      figma.ui.postMessage({
        type: response.type,
        requestId: response.requestId,
        channel: message.channel,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
};
