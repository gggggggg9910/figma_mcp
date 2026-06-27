var REST_EXPORT_SETTINGS = { format: "JSON_REST_V1" };
var EXPORT_TIMEOUT_MS = 30000;

function isExportableNode(node) {
  return node && node.type !== "DOCUMENT" && node.type !== "PAGE";
}

function mergeMap(target, source) {
  var key;
  if (!source) return;
  for (key in source) {
    if (Object.prototype.hasOwnProperty.call(source, key)) target[key] = source[key];
  }
}

function withTimeout(promise, label, timeoutMs) {
  return Promise.race([
    promise,
    new Promise(function(_, reject) {
      setTimeout(function() {
        reject(new Error(label + " timed out after " + timeoutMs + "ms"));
      }, timeoutMs);
    }),
  ]);
}

function exportRestNode(node) {
  if (!isExportableNode(node)) {
    throw new Error("Node " + (node && node.id ? node.id : "") + " is not exportable");
  }
  return withTimeout(node.exportAsync(REST_EXPORT_SETTINGS), "rest:" + node.id, 90000);
}

function getNodesByIds(nodeIds) {
  return Promise.all(nodeIds.map(function(id) {
    return figma.getNodeByIdAsync(id);
  })).then(function(nodes) {
    return nodes.filter(isExportableNode);
  });
}

function getContainingPage(node) {
  var current = node;
  while (current && current.type !== "PAGE") current = current.parent;
  if (!current || current.type !== "PAGE") {
    throw new Error("Node " + (node && node.id ? node.id : "") + " is not inside a page");
  }
  return current;
}

function findDescendantByName(root, name) {
  var stack = root.children.slice();
  while (stack.length > 0) {
    var node = stack.pop();
    if (node && node.children && node.children.length) {
      for (var i = 0; i < node.children.length; i++) stack.push(node.children[i]);
    }
    if (isExportableNode(node) && node.name === name) return node;
  }
  return null;
}

function findNodeByPath(path) {
  var segments = path.split("/").filter(function(segment) { return segment.length > 0; });
  if (segments.length === 0) return null;

  var page = null;
  for (var i = 0; i < figma.root.children.length; i++) {
    var child = figma.root.children[i];
    if (child.type === "PAGE" && child.name === segments[0]) {
      page = child;
      break;
    }
  }
  if (!page) return null;

  var current = page;
  for (var index = 1; index < segments.length; index += 1) {
    var segment = segments[index];
    var next = null;
    for (var j = 0; j < current.children.length; j++) {
      if (current.children[j].name === segment) {
        next = current.children[j];
        break;
      }
    }
    if (!next || !isExportableNode(next)) {
      if (index === segments.length - 1) return findDescendantByName(page, segment);
      return null;
    }
    current = next;
  }

  return isExportableNode(current) ? current : null;
}

function findNodesByPaths(paths) {
  var nodes = [];
  var seen = {};
  for (var i = 0; i < paths.length; i++) {
    var node = findNodeByPath(paths[i]);
    if (!node || seen[node.id]) continue;
    seen[node.id] = true;
    nodes.push(node);
  }
  return nodes;
}

function getDefaultExportNodes() {
  return figma.currentPage.children.filter(isExportableNode);
}

function buildFilePayload(nodes) {
  var components = {};
  var componentSets = {};
  var styles = {};
  var schemaVersion = 0;
  var pageGroups = {};

  nodes.forEach(function(node) {
    var page = getContainingPage(node);
    if (!pageGroups[page.id]) pageGroups[page.id] = { page: page, nodes: [] };
    pageGroups[page.id].nodes.push(node);
  });

  var documentChildren = [];
  var chain = Promise.resolve();

  Object.keys(pageGroups).forEach(function(pageId) {
    var group = pageGroups[pageId];
    var pageChildren = [];

    group.nodes.forEach(function(node) {
      chain = chain.then(function() {
        return exportRestNode(node).then(function(payload) {
          if (payload.document) pageChildren.push(payload.document);
          mergeMap(components, payload.components);
          mergeMap(componentSets, payload.componentSets);
          mergeMap(styles, payload.styles);
          if (payload.schemaVersion) schemaVersion = payload.schemaVersion;
        }).catch(function(error) {
          console.warn("[trackman] export REST node failed", node.id, error);
        });
      });
    });

    documentChildren.push({
      id: group.page.id,
      name: group.page.name,
      type: "CANVAS",
      _children: pageChildren,
    });
  });

  return chain.then(function() {
    for (var i = 0; i < documentChildren.length; i++) {
      documentChildren[i].children = documentChildren[i]._children;
      delete documentChildren[i]._children;
    }

    return {
      document: {
        id: "0:0",
        name: figma.root.name || "Document",
        type: "DOCUMENT",
        children: documentChildren,
      },
      components: components,
      componentSets: componentSets,
      schemaVersion: schemaVersion,
      styles: styles,
      name: figma.root.name || "",
      lastModified: new Date().toISOString(),
      thumbnailUrl: "",
      version: "",
      role: "owner",
      editorType: "figma",
      linkAccess: "view",
    };
  });
}

function getRequestNodeIds(request) {
  if (request.nodeIds && request.nodeIds.length) return request.nodeIds;
  if (request.params && request.params.ids) return request.params.ids;
  return [];
}

function getRequestPaths(request) {
  if (!request.params || !request.params.paths) return [];
  return request.params.paths.filter(function(path) { return !!path; });
}

function exportFile(request) {
  var requestedIds = getRequestNodeIds(request);
  var requestedPaths = getRequestPaths(request);
  var nodesPromise;

  if (requestedPaths.length > 0) {
    var pathNodes = findNodesByPaths(requestedPaths);
    if (pathNodes.length === 0) {
      return Promise.reject(new Error("Cannot find nodes at: " + requestedPaths.join(", ")));
    }
    nodesPromise = Promise.resolve(pathNodes);
  } else if (requestedIds.length > 0) {
    nodesPromise = getNodesByIds(requestedIds);
  } else {
    nodesPromise = Promise.resolve(getDefaultExportNodes());
  }

  return nodesPromise.then(function(nodes) {
    return buildFilePayload(nodes);
  }).then(function(data) {
    return { type: request.type, requestId: request.requestId, data: data };
  });
}

function exportNodes(request) {
  var nodeIds = getRequestNodeIds(request);
  var nodesWrapper = {};
  var chain = Promise.resolve();

  if (nodeIds.length === 0) throw new Error("nodeIds is required");

  return getNodesByIds(nodeIds).then(function(nodes) {
    nodes.forEach(function(node) {
      chain = chain.then(function() {
        return exportRestNode(node).then(function(payload) {
          nodesWrapper[node.id] = {
            document: payload.document,
            components: payload.components || {},
            componentSets: payload.componentSets || {},
            schemaVersion: payload.schemaVersion || 0,
            styles: payload.styles || {},
          };
        });
      });
    });

    return chain;
  }).then(function() {
    return {
      type: request.type,
      requestId: request.requestId,
      data: {
        name: figma.root.name || "",
        lastModified: new Date().toISOString(),
        thumbnailUrl: "",
        version: "",
        role: "owner",
        nodes: nodesWrapper,
        editorType: "figma",
        linkAccess: "view",
      },
    };
  });
}

function getVisibleImageFill(node) {
  if (!("fills" in node) || !Array.isArray(node.fills)) return null;
  for (var i = 0; i < node.fills.length; i++) {
    var fill = node.fills[i];
    if (fill.type === "IMAGE" && fill.visible !== false && fill.imageHash) return fill;
  }
  return null;
}

function shouldCloneExport(node) {
  return node.type === "GROUP" || node.type === "BOOLEAN_OPERATION" || node.type === "VECTOR";
}

function exportNodeBytes(node, settings) {
  if (settings.format === "SVG" || settings.format === "PDF") {
    return withTimeout(node.exportAsync(settings), "bytes:" + node.id, EXPORT_TIMEOUT_MS);
  }

  var parent = figma.currentPage;
  var current = node;
  while (current && current.type !== "PAGE") current = current.parent;
  if (current && current.type === "PAGE") parent = current;

  var bounds = node.absoluteRenderBounds || node.absoluteBoundingBox || {
    x: 0,
    y: 0,
    width: "width" in node ? node.width : 1,
    height: "height" in node ? node.height : 1,
  };

  var frame = figma.createFrame();
  frame.name = "__figma_mcp_export_temp__";
  frame.resize(Math.max(1, bounds.width), Math.max(1, bounds.height));
  frame.x = bounds.x;
  frame.y = bounds.y;
  frame.fills = [];
  frame.strokes = [];
  frame.clipsContent = false;
  parent.appendChild(frame);

  return Promise.resolve().then(function() {
    var clone = node.clone();
    frame.appendChild(clone);
    clone.x = 0;
    clone.y = 0;
    return withTimeout(frame.exportAsync(settings), "clone:" + node.id, EXPORT_TIMEOUT_MS);
  }).finally(function() {
    if (!frame.removed) frame.remove();
  });
}

function exportTrackmanNodeAsset(node, format, scale) {
  if (format === "SVG") {
    return withTimeout(node.exportAsync({ format: "SVG" }), "svg:" + node.id, EXPORT_TIMEOUT_MS).then(function(bytes) {
      return { bytes: bytes, method: "svg" };
    });
  }

  var imageFill = getVisibleImageFill(node);
  if (imageFill && imageFill.imageHash) {
    return withTimeout(figma.getImageByHashAsync(imageFill.imageHash), "imageHash:" + node.id, EXPORT_TIMEOUT_MS).then(function(bytes) {
      return { bytes: bytes, method: "imageHash" };
    }).catch(function(error) {
      console.warn("[trackman] imageHash export failed, falling back", node.id, error);
      return exportTrackmanNodeAssetPng(node, scale);
    });
  }

  return exportTrackmanNodeAssetPng(node, scale);
}

function exportTrackmanNodeAssetPng(node, scale) {
  var settings = {
    format: "PNG",
    constraint: { type: "SCALE", value: scale > 0 ? scale : 1 },
  };

  if (shouldCloneExport(node)) {
    return exportNodeBytes(node, settings).then(function(bytes) {
      return { bytes: bytes, method: "clone" };
    });
  }

  return withTimeout(node.exportAsync(settings), "direct:" + node.id, EXPORT_TIMEOUT_MS).then(function(bytes) {
    if (bytes.length < 128) {
      return exportNodeBytes(node, settings).then(function(cloned) {
        return { bytes: cloned, method: "clone-small-direct" };
      });
    }
    return { bytes: bytes, method: "direct" };
  }).catch(function(error) {
    console.warn("[trackman] direct PNG export failed, trying clone frame", node.id, error);
    return exportNodeBytes(node, settings).then(function(bytes) {
      return { bytes: bytes, method: "clone-fallback" };
    });
  });
}

function exportNodeAssets(request) {
  var nodeIds = getRequestNodeIds(request);
  var requestedFormat = request.params && request.params.format ? request.params.format : "";
  var format = requestedFormat === "svg" || requestedFormat === "SVG" ? "SVG" : "PNG";
  var scale = Number(request.params && request.params.scale ? request.params.scale : 1);
  var exports = [];
  var chain = Promise.resolve();

  if (nodeIds.length === 0) throw new Error("nodeIds is required");

  return getNodesByIds(nodeIds).then(function(nodes) {
    nodes.forEach(function(node) {
      chain = chain.then(function() {
        return exportTrackmanNodeAsset(node, format, scale).then(function(result) {
          if (!result.bytes || result.bytes.length < 32) {
            throw new Error("export produced empty bytes via " + result.method);
          }
          exports.push({
            nodeId: node.id,
            nodeName: node.name,
            format: format,
            method: result.method,
            base64: figma.base64Encode(result.bytes),
            width: "width" in node ? node.width : 0,
            height: "height" in node ? node.height : 0,
          });
        }).catch(function(error) {
          console.warn("[trackman] export node asset failed", node.id, error);
        });
      });
    });

    return chain;
  }).then(function() {
    if (exports.length === 0) {
      console.warn("[trackman] export node assets produced no results for", nodeIds.join(", "));
    }
    return { type: request.type, requestId: request.requestId, data: { exports: exports } };
  });
}

function handleTrackManRequest(request) {
  switch (request.type) {
    case "trackman_get_file":
      return exportFile(request);
    case "trackman_get_nodes":
      return exportNodes(request);
    case "trackman_export_nodes":
      return exportNodeAssets(request);
    case "trackman_get_metadata":
      return Promise.resolve({
        type: request.type,
        requestId: request.requestId,
        data: {
          fileName: figma.root.name,
          fileKey: figma.fileKey || "",
          currentPageId: figma.currentPage.id,
          currentPageName: figma.currentPage.name,
          selectionCount: figma.currentPage.selection.length,
        },
      });
    default:
      return Promise.resolve(null);
  }
}

function sendStatus() {
  figma.ui.postMessage({
    type: "plugin-status",
    payload: {
      fileName: figma.root.name,
      pageName: figma.currentPage.name,
      selectionCount: figma.currentPage.selection.length,
    },
  });
}

function handleRequest(request) {
  return handleTrackManRequest(request).then(function(result) {
    if (result === null) throw new Error("Unknown request type: " + request.type);
    return result;
  }).catch(function(error) {
    return {
      type: request.type,
      requestId: request.requestId,
      error: error instanceof Error ? error.message : String(error),
    };
  });
}

figma.showUI(__html__, { width: 320, height: 230 });
sendStatus();

figma.on("selectionchange", function() {
  sendStatus();
});

figma.on("currentpagechange", function() {
  sendStatus();
});

figma.ui.onmessage = function(message) {
  if (message.type === "ui-ready") {
    sendStatus();
    return;
  }

  if (message.type === "get_ws_config") {
    figma.clientStorage.getAsync("ws_config").then(function(config) {
      figma.ui.postMessage({
        type: "ws_config",
        host: config && config.host ? config.host : "127.0.0.1",
        port: config && config.port ? config.port : "1994",
      });
    });
    return;
  }

  if (message.type === "save_ws_config") {
    figma.clientStorage.setAsync("ws_config", {
      host: message.host,
      port: message.port,
    });
    return;
  }

  if (message.type === "server-request") {
    handleRequest(message.payload).then(function(response) {
      try {
        figma.ui.postMessage(response);
      } catch (err) {
        figma.ui.postMessage({
          type: response.type,
          requestId: response.requestId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
  }
};
