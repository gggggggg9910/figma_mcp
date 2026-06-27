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

function findChildByName(parent, name) {
  if (!parent || !("children" in parent)) return null;
  for (var i = 0; i < parent.children.length; i++) {
    if (parent.children[i].name === name) return parent.children[i];
  }
  return null;
}

function findDescendant(parent, name) {
  var direct = findChildByName(parent, name);
  if (direct) return direct;
  return findDescendantByName(parent, name);
}

function hexToRgb(hex) {
  var clean = hex.replace("#", "");
  return {
    r: parseInt(clean.slice(0, 2), 16) / 255,
    g: parseInt(clean.slice(2, 4), 16) / 255,
    b: parseInt(clean.slice(4, 6), 16) / 255,
    a: clean.length >= 8 ? parseInt(clean.slice(6, 8), 16) / 255 : 1,
  };
}

function makeSolidPaint(colorInput, opacityOverride) {
  var rgb = typeof colorInput === "string" ? hexToRgb(colorInput) : colorInput;
  var eff = opacityOverride != null ? opacityOverride : rgb.a;
  var paint = { type: "SOLID", color: { r: rgb.r, g: rgb.g, b: rgb.b } };
  if (eff !== 1) paint.opacity = eff;
  return paint;
}

function getBounds(node) {
  if ("x" in node && "y" in node && "width" in node && "height" in node) {
    return { x: node.x, y: node.y, width: node.width, height: node.height };
  }
  return null;
}

function loadTextFont(textNode) {
  var fontName = typeof textNode.fontName === "symbol"
    ? { family: "Inter", style: "Regular" }
    : textNode.fontName;
  return figma.loadFontAsync(fontName);
}

function createSelectedRolePanel(request) {
  var p = request.params || {};
  var sourceId = p.sourceNodeId || "147:284";
  var offsetX = p.x != null ? p.x : 1000;
  var offsetY = p.y != null ? p.y : 0;

  return figma.getNodeByIdAsync(sourceId).then(function(source) {
    if (!source) throw new Error("LoginPanel source not found: " + sourceId);
    var panel = source.clone();
    panel.name = "SelectedRolePanel";
    panel.x = offsetX;
    panel.y = offsetY;

    var loginWindow = findDescendant(panel, "login-window-inner");
    if (!loginWindow) throw new Error("login-window-inner not found in clone");

    var txtTitle = findDescendant(panel, "TxtTitle");
    var titleLabel = findDescendant(loginWindow, "Title_Label");
    var loginFields = findDescendant(loginWindow, "login-fields");
    var loginContent = findDescendant(loginWindow, "login-content-area");
    var loginBtn = findDescendant(loginWindow, "LoginBtn");
    var loginBtnSource = findDescendant(loginWindow, "LoginBtn__source");
    var accountTemplate = loginFields ? findChildByName(loginFields, "Account") : null;

    var fontChain = Promise.resolve();
    if (txtTitle) fontChain = fontChain.then(function() { return loadTextFont(txtTitle); });
    if (titleLabel) fontChain = fontChain.then(function() { return loadTextFont(titleLabel); });

    return fontChain.then(function() {
      if (txtTitle) txtTitle.characters = "选择勇者";
      if (titleLabel) titleLabel.characters = "选择勇者";
      if (loginContent) loginContent.visible = false;

      var roleList = figma.createFrame();
      roleList.name = "role-list";
      roleList.layoutMode = "VERTICAL";
      roleList.itemSpacing = 12;
      roleList.primaryAxisAlignItems = "MIN";
      roleList.counterAxisAlignItems = "STRETCH";
      roleList.fills = [];
      roleList.strokes = [];
      roleList.resize(322, 150);
      roleList.x = 48;
      roleList.y = 72;

      var txtInfo = figma.createText();
      txtInfo.name = "TxtInfo";
      var infoFont = { family: "Noto Sans SC", style: "Bold" };
      return figma.loadFontAsync(infoFont).catch(function() {
        infoFont = { family: "Inter", style: "Bold" };
        return figma.loadFontAsync(infoFont);
      }).then(function() {
        txtInfo.fontName = infoFont;
        txtInfo.fontSize = 14;
        txtInfo.characters = "未选择勇者";
        txtInfo.fills = [makeSolidPaint("#52402A")];
        txtInfo.textAlignHorizontal = "CENTER";
        txtInfo.resize(322, 20);
        txtInfo.x = 48;
        txtInfo.y = 48;

        loginWindow.appendChild(txtInfo);
        loginWindow.appendChild(roleList);

        var roleNames = ["Role1", "Role2", "Role3"];
        var roleChain = Promise.resolve();
        roleNames.forEach(function(roleName, index) {
          roleChain = roleChain.then(function() {
            var roleBtn;
            if (accountTemplate) {
              roleBtn = accountTemplate.clone();
              var label = findChildByName(roleBtn, "Account_Label");
              var value = findChildByName(roleBtn, "Account_Value");
              if (label) label.visible = false;
              if (value) {
                return loadTextFont(value).then(function() {
                  value.characters = "创建勇者";
                  value.x = 17;
                  value.textAlignHorizontal = "CENTER";
                }).then(function() {
                  roleBtn.name = roleName;
                  roleBtn.y = index * 54;
                  roleList.appendChild(roleBtn);
                });
              }
              roleBtn.name = roleName;
              roleList.appendChild(roleBtn);
              return null;
            }
            roleBtn = figma.createFrame();
            roleBtn.name = roleName;
            roleBtn.resize(322, 42);
            roleBtn.fills = [makeSolidPaint("#2B211B")];
            roleBtn.strokes = [makeSolidPaint("#8D6440")];
            roleBtn.strokeWeight = 1;
            roleBtn.cornerRadius = 5;
            var roleText = figma.createText();
            roleText.characters = "创建勇者";
            roleText.fills = [makeSolidPaint("#E7BE82")];
            roleBtn.appendChild(roleText);
            roleList.appendChild(roleBtn);
            return null;
          });
        });

        return roleChain.then(function() {
          if (loginFields) loginFields.remove();
          if (loginBtnSource) loginBtnSource.remove();

          if (loginBtn) {
            loginBtn.name = "EnterGame";
            var btnText = findChildByName(loginBtn, "LoginBtnText");
            if (btnText) {
              return loadTextFont(btnText).then(function() {
                btnText.characters = "进入";
              });
            }
          }
        }).then(function() {
          figma.commitUndo();
          return {
            type: request.type,
            requestId: request.requestId,
            data: {
              id: panel.id,
              name: panel.name,
              bounds: getBounds(panel),
            },
          };
        });
      });
    });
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
          pluginVersion: "2026-06-27-selected-role",
        },
      });
    case "trackman_create_selected_role_panel":
      return createSelectedRolePanel(request);
    default:
      return Promise.resolve(null);
  }
}

function hexToRgb(hex) {
  var clean = hex.replace("#", "");
  return {
    r: parseInt(clean.slice(0, 2), 16) / 255,
    g: parseInt(clean.slice(2, 4), 16) / 255,
    b: parseInt(clean.slice(4, 6), 16) / 255,
    a: clean.length >= 8 ? parseInt(clean.slice(6, 8), 16) / 255 : 1,
  };
}

function makeSolidPaint(colorInput, opacityOverride) {
  var rgb = typeof colorInput === "string" ? hexToRgb(colorInput) : colorInput;
  var eff = opacityOverride != null ? opacityOverride : rgb.a;
  var paint = { type: "SOLID", color: { r: rgb.r, g: rgb.g, b: rgb.b } };
  if (eff !== 1) paint.opacity = eff;
  return paint;
}

function getBounds(node) {
  if ("x" in node && "y" in node && "width" in node && "height" in node) {
    return { x: node.x, y: node.y, width: node.width, height: node.height };
  }
  return null;
}

function getParentNode(parentId) {
  if (!parentId) return Promise.resolve(figma.currentPage);
  return figma.getNodeByIdAsync(parentId).then(function(parent) {
    if (!parent) throw new Error("Parent node not found: " + parentId);
    if (!("appendChild" in parent)) throw new Error("Node " + parentId + " cannot have children");
    return parent;
  });
}

function applyAutoLayout(frame, p) {
  if (p.layoutMode != null) frame.layoutMode = p.layoutMode;
  if (p.paddingTop != null) frame.paddingTop = Number(p.paddingTop);
  if (p.paddingRight != null) frame.paddingRight = Number(p.paddingRight);
  if (p.paddingBottom != null) frame.paddingBottom = Number(p.paddingBottom);
  if (p.paddingLeft != null) frame.paddingLeft = Number(p.paddingLeft);
  if (p.itemSpacing != null) frame.itemSpacing = Number(p.itemSpacing);
  if (frame.layoutMode !== "NONE") {
    if (p.primaryAxisAlignItems) frame.primaryAxisAlignItems = p.primaryAxisAlignItems;
    if (p.counterAxisAlignItems) frame.counterAxisAlignItems = p.counterAxisAlignItems;
    if (p.primaryAxisSizingMode) frame.primaryAxisSizingMode = p.primaryAxisSizingMode;
    if (p.counterAxisSizingMode) frame.counterAxisSizingMode = p.counterAxisSizingMode;
    if (p.layoutWrap) frame.layoutWrap = p.layoutWrap;
    if (p.counterAxisSpacing != null && frame.layoutWrap === "WRAP") {
      frame.counterAxisSpacing = Number(p.counterAxisSpacing);
    }
  }
}

function serializeNode(node, depth) {
  if (!node || node.type === "DOCUMENT") return null;
  var result = { id: node.id, name: node.name, type: node.type, bounds: getBounds(node) };
  if ("visible" in node && node.visible === false) result.visible = false;
  if ("opacity" in node && node.opacity !== 1) result.opacity = node.opacity;
  if ("characters" in node) result.characters = node.characters;
  if (depth > 0 && "children" in node) {
    result.children = [];
    for (var i = 0; i < node.children.length; i++) {
      var child = serializeNode(node.children[i], depth - 1);
      if (child) result.children.push(child);
    }
  } else if ("children" in node) {
    result.childCount = node.children.length;
  }
  return result;
}

function isTrackmanRequest(type) {
  return typeof type === "string" && type.indexOf("trackman_") === 0;
}

function base64ToBytes(base64) {
  return figma.base64Decode(base64);
}

function walkSceneTree(root, visitor) {
  if (!root) return;
  visitor(root);
  if ("children" in root) {
    for (var i = 0; i < root.children.length; i++) walkSceneTree(root.children[i], visitor);
  }
}

function forEachNodeId(nodeIds, fn) {
  var results = [];
  var chain = Promise.resolve();
  nodeIds.forEach(function(nid) {
    chain = chain.then(function() {
      return figma.getNodeByIdAsync(nid).then(function(n) { return fn(n, nid, results); });
    });
  });
  return chain.then(function() { return results; });
}

function resolvePage(p) {
  if (p.pageId) {
    return figma.getNodeByIdAsync(p.pageId).then(function(found) {
      if (!found || found.type !== "PAGE") throw new Error("Page not found: " + p.pageId);
      return found;
    });
  }
  if (p.pageName) {
    for (var i = 0; i < figma.root.children.length; i++) {
      if (figma.root.children[i].name === p.pageName) return Promise.resolve(figma.root.children[i]);
    }
    return Promise.reject(new Error("Page not found with name: " + p.pageName));
  }
  return Promise.reject(new Error("pageId or pageName is required"));
}

function collectTextNodes(root, out) {
  walkSceneTree(root, function(n) {
    if (n.type === "TEXT") {
      out.push({
        id: n.id,
        name: n.name,
        characters: n.characters,
        fontSize: typeof n.fontSize === "symbol" ? "mixed" : n.fontSize,
      });
    }
  });
}

function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value === "string") {
    try { return JSON.parse(value); } catch (e) { return []; }
  }
  return [];
}

function parseVariableValue(type, value) {
  if (type === "COLOR") {
    if (typeof value === "string") return hexToRgb(value);
    return value;
  }
  if (type === "FLOAT") return typeof value === "number" ? value : parseFloat(String(value));
  if (type === "BOOLEAN") return value === true || value === "true";
  return String(value);
}

function setNodeReactions(node, reactions) {
  if (typeof node.setReactionsAsync === "function") return node.setReactionsAsync(reactions);
  node.reactions = reactions;
  return Promise.resolve();
}

function buildReactionPayload(r) {
  var actions = r.actions ? r.actions : (r.action != null ? [r.action] : []);
  return { trigger: r.trigger != null ? r.trigger : null, actions: actions };
}

function nestTokenPath(root, parts, leaf) {
  var obj = root;
  for (var i = 0; i < parts.length - 1; i++) {
    if (!obj[parts[i]]) obj[parts[i]] = {};
    obj = obj[parts[i]];
  }
  obj[parts[parts.length - 1]] = leaf;
}

function mapEffectInput(e) {
  if (e.type === "LAYER_BLUR" || e.type === "BACKGROUND_BLUR") {
    return { type: e.type, radius: Number(e.radius != null ? e.radius : 4), visible: e.visible !== false };
  }
  var rgb = hexToRgb(e.color || "#000000");
  return {
    type: e.type,
    color: { r: rgb.r, g: rgb.g, b: rgb.b, a: e.opacity != null ? Number(e.opacity) : 0.25 },
    offset: { x: Number(e.offsetX != null ? e.offsetX : 0), y: Number(e.offsetY != null ? e.offsetY : 4) },
    radius: Number(e.radius != null ? e.radius : 4),
    spread: Number(e.spread != null ? e.spread : 0),
    visible: e.visible !== false,
    blendMode: e.blendMode || "NORMAL",
  };
}

function findDescendantByNameFrom(root, name) {
  if (!root || !("children" in root)) return null;
  var stack = root.children.slice();
  while (stack.length > 0) {
    var node = stack.pop();
    if (node && "children" in node && node.children.length) {
      for (var i = 0; i < node.children.length; i++) stack.push(node.children[i]);
    }
    if (isExportableNode(node) && node.name === name) return node;
  }
  return null;
}

function handleMcpReadRequest(request) {
  switch (request.type) {
    case "get_metadata":
      return Promise.resolve({
        type: request.type,
        requestId: request.requestId,
        data: {
          fileName: figma.root.name,
          currentPageId: figma.currentPage.id,
          currentPageName: figma.currentPage.name,
          pageCount: figma.root.children.length,
          pages: figma.root.children.map(function(page) { return { id: page.id, name: page.name }; }),
        },
      });
    case "get_node": {
      var nodeId = request.nodeIds && request.nodeIds[0];
      if (!nodeId) return Promise.reject(new Error("nodeIds is required for get_node"));
      return figma.getNodeByIdAsync(nodeId).then(function(node) {
        if (!node || node.type === "DOCUMENT") throw new Error("Node not found: " + nodeId);
        return {
          type: request.type,
          requestId: request.requestId,
          data: serializeNode(node, 10),
        };
      });
    }
    case "search_nodes": {
      var query = request.params && request.params.query ? request.params.query.toLowerCase() : "";
      var scopeNodeId = request.params && request.params.nodeId;
      var types = request.params && request.params.types ? request.params.types : [];
      var limit = request.params && request.params.limit ? request.params.limit : 50;
      return figma.getNodeByIdAsync(scopeNodeId || figma.currentPage.id).then(function(root) {
        if (!root) throw new Error("Node not found: " + scopeNodeId);
        var results = [];
        var search = function(n) {
          if (results.length >= limit) return;
          if (n !== root) {
            var nameMatch = !query || n.name.toLowerCase().indexOf(query) >= 0;
            var typeMatch = types.length === 0 || types.indexOf(n.type) >= 0;
            if (nameMatch && typeMatch) {
              results.push({ id: n.id, name: n.name, type: n.type, bounds: getBounds(n) });
            }
          }
          if (results.length < limit && "children" in n) {
            for (var i = 0; i < n.children.length; i++) search(n.children[i]);
          }
        };
        search(root);
        return {
          type: request.type,
          requestId: request.requestId,
          data: { count: results.length, nodes: results },
        };
      });
    }

    case "get_document":
      return Promise.resolve({
        type: request.type,
        requestId: request.requestId,
        data: serializeNode(figma.currentPage, 20),
      });

    case "get_pages":
      return Promise.resolve({
        type: request.type,
        requestId: request.requestId,
        data: {
          currentPageId: figma.currentPage.id,
          pages: figma.root.children.map(function(page) { return { id: page.id, name: page.name }; }),
        },
      });

    case "get_selection": {
      var selected = [];
      for (var si = 0; si < figma.currentPage.selection.length; si++) {
        var sn = serializeNode(figma.currentPage.selection[si], 8);
        if (sn) selected.push(sn);
      }
      return Promise.resolve({
        type: request.type,
        requestId: request.requestId,
        data: selected,
      });
    }

    case "get_nodes_info": {
      var ids = request.nodeIds || [];
      if (ids.length === 0) return Promise.reject(new Error("nodeIds is required for get_nodes_info"));
      return Promise.all(ids.map(function(id) { return figma.getNodeByIdAsync(id); })).then(function(nodes) {
        var data = [];
        for (var ni = 0; ni < nodes.length; ni++) {
          if (nodes[ni] && nodes[ni].type !== "DOCUMENT") {
            var item = serializeNode(nodes[ni], 8);
            if (item) data.push(item);
          }
        }
        return { type: request.type, requestId: request.requestId, data: data };
      });
    }

    case "get_design_context": {
      var ctxDepth = request.params && request.params.depth != null ? request.params.depth : 2;
      var ctxSelection = figma.currentPage.selection;
      var ctxNodes = [];
      if (ctxSelection.length > 0) {
        for (var ci = 0; ci < ctxSelection.length; ci++) {
          var cn = serializeNode(ctxSelection[ci], ctxDepth);
          if (cn) ctxNodes.push(cn);
        }
      } else {
        var pageNode = serializeNode(figma.currentPage, ctxDepth);
        if (pageNode) ctxNodes.push(pageNode);
      }
      return Promise.resolve({
        type: request.type,
        requestId: request.requestId,
        data: {
          fileName: figma.root.name,
          currentPage: { id: figma.currentPage.id, name: figma.currentPage.name },
          selectionCount: ctxSelection.length,
          context: ctxNodes,
        },
      });
    }

    case "get_viewport":
      return Promise.resolve({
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
      });

    case "get_fonts": {
      var fontMap = {};
      walkSceneTree(figma.currentPage, function(n) {
        if (n.type !== "TEXT" || typeof n.fontName === "symbol") return;
        var key = n.fontName.family + "::" + n.fontName.style;
        if (!fontMap[key]) fontMap[key] = { family: n.fontName.family, style: n.fontName.style, nodeCount: 0 };
        fontMap[key].nodeCount++;
      });
      var fonts = Object.keys(fontMap).map(function(k) { return fontMap[k]; });
      fonts.sort(function(a, b) { return b.nodeCount - a.nodeCount; });
      return Promise.resolve({
        type: request.type,
        requestId: request.requestId,
        data: { count: fonts.length, fonts: fonts },
      });
    }

    case "get_reactions": {
      var reactionNodeId = request.nodeIds && request.nodeIds[0];
      if (!reactionNodeId) return Promise.reject(new Error("nodeId is required for get_reactions"));
      return figma.getNodeByIdAsync(reactionNodeId).then(function(node) {
        if (!node || node.type === "DOCUMENT") throw new Error("Node not found: " + reactionNodeId);
        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            nodeId: node.id,
            name: node.name,
            reactions: "reactions" in node ? node.reactions : [],
          },
        };
      });
    }

    case "scan_text_nodes": {
      var scanRootId = request.params && request.params.nodeId;
      if (!scanRootId) return Promise.reject(new Error("nodeId is required for scan_text_nodes"));
      return figma.getNodeByIdAsync(scanRootId).then(function(root) {
        if (!root) throw new Error("Node not found: " + scanRootId);
        var textNodes = [];
        collectTextNodes(root, textNodes);
        return {
          type: request.type,
          requestId: request.requestId,
          data: { count: textNodes.length, textNodes: textNodes },
        };
      });
    }

    case "scan_nodes_by_types": {
      var typeRootId = request.params && request.params.nodeId;
      var scanTypes = request.params && request.params.types ? request.params.types : [];
      if (!typeRootId) return Promise.reject(new Error("nodeId is required for scan_nodes_by_types"));
      if (scanTypes.length === 0) return Promise.reject(new Error("types must be a non-empty array"));
      return figma.getNodeByIdAsync(typeRootId).then(function(root) {
        if (!root) throw new Error("Node not found: " + typeRootId);
        var matches = [];
        walkSceneTree(root, function(n) {
          if (n === root) return;
          if ("visible" in n && !n.visible) return;
          if (scanTypes.indexOf(n.type) >= 0) {
            matches.push({ id: n.id, name: n.name, type: n.type, bounds: getBounds(n) });
          }
        });
        return {
          type: request.type,
          requestId: request.requestId,
          data: { count: matches.length, nodes: matches },
        };
      });
    }

    default:
      return Promise.resolve(null);
  }
}

function handleMcpStyleReadRequest(request) {
  switch (request.type) {
    case "get_styles":
      return Promise.all([
        figma.getLocalPaintStylesAsync(),
        figma.getLocalTextStylesAsync(),
        figma.getLocalEffectStylesAsync(),
        figma.getLocalGridStylesAsync(),
      ]).then(function(all) {
        return {
          type: request.type,
          requestId: request.requestId,
          data: {
            paints: all[0].map(function(s) { return { id: s.id, name: s.name, paints: s.paints }; }),
            text: all[1].map(function(s) {
              return {
                id: s.id,
                name: s.name,
                fontSize: s.fontSize,
                fontFamily: s.fontName ? s.fontName.family : undefined,
                fontStyle: s.fontName ? s.fontName.style : undefined,
              };
            }),
            effects: all[2].map(function(s) { return { id: s.id, name: s.name, effects: s.effects }; }),
            grids: all[3].map(function(s) { return { id: s.id, name: s.name, layoutGrids: s.layoutGrids }; }),
          },
        };
      });

    case "get_variable_defs":
      return figma.variables.getLocalVariableCollectionsAsync().then(function(collections) {
        var chain = Promise.resolve([]);
        collections.forEach(function(collection) {
          chain = chain.then(function(acc) {
            return Promise.all(collection.variableIds.map(function(id) {
              return figma.variables.getVariableByIdAsync(id);
            })).then(function(variables) {
              acc.push({
                id: collection.id,
                name: collection.name,
                modes: collection.modes.map(function(mode) { return { modeId: mode.modeId, name: mode.name }; }),
                variables: variables.filter(Boolean).map(function(variable) {
                  return {
                    id: variable.id,
                    name: variable.name,
                    resolvedType: variable.resolvedType,
                    valuesByMode: variable.valuesByMode,
                  };
                }),
              });
              return acc;
            });
          });
        });
        return chain.then(function(variableData) {
          return { type: request.type, requestId: request.requestId, data: { collections: variableData } };
        });
      });

    case "get_local_components": {
      var components = [];
      var pageChain = Promise.resolve();
      figma.root.children.forEach(function(page) {
        pageChain = pageChain.then(function() {
          return page.loadAsync().then(function() {
            if (!page.findAllWithCriteria) return;
            var nodes = page.findAllWithCriteria({ types: ["COMPONENT", "COMPONENT_SET"] });
            for (var i = 0; i < nodes.length; i++) {
              var n = nodes[i];
              if (n.type === "COMPONENT") {
                components.push({
                  id: n.id,
                  name: n.name,
                  key: "key" in n ? n.key : null,
                  componentSetId: n.parent && n.parent.type === "COMPONENT_SET" ? n.parent.id : null,
                });
              }
            }
          });
        });
      });
      return pageChain.then(function() {
        return {
          type: request.type,
          requestId: request.requestId,
          data: { count: components.length, components: components },
        };
      });
    }

    case "get_annotations": {
      var annNodeId = request.params && request.params.nodeId;
      function nodeAnnotations(n) {
        return Array.isArray(n.annotations) ? n.annotations : null;
      }
      if (annNodeId) {
        return figma.getNodeByIdAsync(annNodeId).then(function(node) {
          if (!node) throw new Error("Node not found: " + annNodeId);
          var merged = [];
          walkSceneTree(node, function(n) {
            var anns = nodeAnnotations(n);
            if (anns) {
              for (var ai = 0; ai < anns.length; ai++) merged.push({ nodeId: n.id, annotation: anns[ai] });
            }
          });
          return {
            type: request.type,
            requestId: request.requestId,
            data: { nodeId: node.id, name: node.name, annotations: merged },
          };
        });
      }
      var annotated = [];
      walkSceneTree(figma.currentPage, function(n) {
        var anns = nodeAnnotations(n);
        if (anns && anns.length > 0) annotated.push({ nodeId: n.id, name: n.name, annotations: anns });
      });
      return Promise.resolve({
        type: request.type,
        requestId: request.requestId,
        data: { annotatedNodes: annotated },
      });
    }

    case "export_tokens": {
      var tokenFormat = request.params && request.params.format ? request.params.format : "json";
      return Promise.all([
        figma.variables.getLocalVariableCollectionsAsync(),
        figma.getLocalPaintStylesAsync(),
      ]).then(function(all) {
        var collections = all[0];
        var paintStyles = all[1];
        if (tokenFormat === "css") {
          var lines = [":root {"];
          var cssChain = Promise.resolve();
          collections.forEach(function(coll) {
            cssChain = cssChain.then(function() {
              var firstMode = coll.modes[0];
              if (!firstMode) return;
              return Promise.all(coll.variableIds.map(function(varId) {
                return figma.variables.getVariableByIdAsync(varId);
              })).then(function(variables) {
                variables.forEach(function(variable) {
                  if (!variable) return;
                  var val = variable.valuesByMode[firstMode.modeId];
                  var cssName = "--" + variable.name.toLowerCase().replace(/[\/\s]+/g, "-").replace(/[^a-z0-9-]/g, "");
                  if (variable.resolvedType === "COLOR" && val && typeof val === "object" && "r" in val) {
                    var r = Math.round(val.r * 255);
                    var g = Math.round(val.g * 255);
                    var b = Math.round(val.b * 255);
                    lines.push(val.a < 1
                      ? "  " + cssName + ": rgba(" + r + ", " + g + ", " + b + ", " + val.a.toFixed(2) + ");"
                      : "  " + cssName + ": rgb(" + r + ", " + g + ", " + b + ");");
                  } else if (variable.resolvedType === "FLOAT" || variable.resolvedType === "STRING" || variable.resolvedType === "BOOLEAN") {
                    lines.push("  " + cssName + ": " + String(val) + ";");
                  }
                });
              });
            });
          });
          return cssChain.then(function() {
            paintStyles.forEach(function(style) {
              if (style.paints.length === 1 && style.paints[0].type === "SOLID") {
                var paint = style.paints[0];
                var cssName = "--" + style.name.toLowerCase().replace(/[\/\s]+/g, "-").replace(/[^a-z0-9-]/g, "");
                var pr = Math.round(paint.color.r * 255);
                var pg = Math.round(paint.color.g * 255);
                var pb = Math.round(paint.color.b * 255);
                var pa = paint.opacity != null ? paint.opacity : 1;
                lines.push(pa < 1
                  ? "  " + cssName + ": rgba(" + pr + ", " + pg + ", " + pb + ", " + pa.toFixed(2) + ");"
                  : "  " + cssName + ": rgb(" + pr + ", " + pg + ", " + pb + ");");
              }
            });
            lines.push("}");
            return { type: request.type, requestId: request.requestId, data: { css: lines.join("\n") } };
          });
        }
        var tokens = {};
        var jsonChain = Promise.resolve();
        collections.forEach(function(coll) {
          jsonChain = jsonChain.then(function() {
            var collTokens = {};
            return Promise.all(coll.variableIds.map(function(varId) {
              return figma.variables.getVariableByIdAsync(varId);
            })).then(function(variables) {
              variables.forEach(function(variable) {
                if (!variable) return;
                var modeValues = {};
                for (var mi = 0; mi < coll.modes.length; mi++) {
                  var mode = coll.modes[mi];
                  modeValues[mode.name] = variable.valuesByMode[mode.modeId];
                }
                nestTokenPath(collTokens, variable.name.split("/"), { type: variable.resolvedType, value: modeValues });
              });
              tokens[coll.name] = collTokens;
            });
          });
        });
        return jsonChain.then(function() {
          var styleTokens = {};
          paintStyles.forEach(function(style) {
            if (style.paints.length === 1 && style.paints[0].type === "SOLID") {
              var sp = style.paints[0];
              var hex = "#" + Math.round(sp.color.r * 255).toString(16).padStart(2, "0")
                + Math.round(sp.color.g * 255).toString(16).padStart(2, "0")
                + Math.round(sp.color.b * 255).toString(16).padStart(2, "0");
              nestTokenPath(styleTokens, style.name.split("/"), { type: "COLOR", value: hex });
            }
          });
          if (Object.keys(styleTokens).length > 0) tokens._styles = { paint: styleTokens };
          return { type: request.type, requestId: request.requestId, data: { tokens: tokens } };
        });
      });
    }

    default:
      return Promise.resolve(null);
  }
}

function handleMcpExportRequest(request) {
  switch (request.type) {
    case "get_screenshot": {
      var format = request.params && request.params.format ? request.params.format : "PNG";
      var scale = request.params && request.params.scale != null ? request.params.scale : 2;
      var targets = [];
      if (request.nodeIds && request.nodeIds.length > 0) {
        return Promise.all(request.nodeIds.map(function(id) { return figma.getNodeByIdAsync(id); })).then(function(nodes) {
          for (var i = 0; i < nodes.length; i++) {
            if (nodes[i] && isExportableNode(nodes[i]) && nodes[i].type !== "PAGE") targets.push(nodes[i]);
          }
          if (targets.length === 0) throw new Error("No nodes to export. Select nodes or provide nodeIds.");
          var exports = [];
          var exportChain = Promise.resolve();
          targets.forEach(function(node) {
            exportChain = exportChain.then(function() {
              return exportTrackmanNodeAsset(node, format === "SVG" ? "SVG" : "PNG", scale).then(function(result) {
                exports.push({
                  nodeId: node.id,
                  nodeName: node.name,
                  format: format,
                  method: result.method,
                  base64: figma.base64Encode(result.bytes),
                  width: node.width,
                  height: node.height,
                });
              });
            });
          });
          return exportChain.then(function() {
            return { type: request.type, requestId: request.requestId, data: { exports: exports } };
          });
        });
      }
      targets = figma.currentPage.selection.filter(function(n) { return isExportableNode(n) && n.type !== "PAGE"; });
      if (targets.length === 0) return Promise.reject(new Error("No nodes to export. Select nodes or provide nodeIds."));
      var directExports = [];
      var directChain = Promise.resolve();
      targets.forEach(function(node) {
        directChain = directChain.then(function() {
          return exportTrackmanNodeAsset(node, format === "SVG" ? "SVG" : "PNG", scale).then(function(result) {
            directExports.push({
              nodeId: node.id,
              nodeName: node.name,
              format: format,
              method: result.method,
              base64: figma.base64Encode(result.bytes),
              width: node.width,
              height: node.height,
            });
          });
        });
      });
      return directChain.then(function() {
        return { type: request.type, requestId: request.requestId, data: { exports: directExports } };
      });
    }

    case "export_frames_to_pdf": {
      var pdfIds = request.nodeIds || [];
      if (pdfIds.length === 0) return Promise.reject(new Error("nodeIds is required and must not be empty"));
      var frames = [];
      var pdfChain = Promise.resolve();
      pdfIds.forEach(function(id) {
        pdfChain = pdfChain.then(function() {
          return figma.getNodeByIdAsync(id).then(function(node) {
            if (!node || node.type === "DOCUMENT" || node.type === "PAGE") {
              throw new Error("Node " + id + " not found or is not exportable");
            }
            return withTimeout(node.exportAsync({ format: "PDF" }), "pdf:" + id, EXPORT_TIMEOUT_MS).then(function(bytes) {
              frames.push({ nodeId: node.id, nodeName: node.name, base64: figma.base64Encode(bytes) });
            });
          });
        });
      });
      return pdfChain.then(function() {
        return { type: request.type, requestId: request.requestId, data: { frames: frames } };
      });
    }

    default:
      return Promise.resolve(null);
  }
}

function handleMcpWriteRequest(request) {
  var p = request.params || {};
  var nodeId = request.nodeIds && request.nodeIds[0];
  var nodeIds = request.nodeIds || [];

  switch (request.type) {
    case "clone_node":
      if (!nodeId) return Promise.reject(new Error("nodeId is required"));
      return figma.getNodeByIdAsync(nodeId).then(function(node) {
        if (!node) throw new Error("Node not found: " + nodeId);
        var clone = node.clone();
        if (p.x != null) clone.x = p.x;
        if (p.y != null) clone.y = p.y;
        if (p.parentId) {
          return getParentNode(p.parentId).then(function(parent) {
            parent.appendChild(clone);
            figma.commitUndo();
            return {
              type: request.type,
              requestId: request.requestId,
              data: { id: clone.id, name: clone.name, type: clone.type, bounds: getBounds(clone) },
            };
          });
        }
        figma.commitUndo();
        return {
          type: request.type,
          requestId: request.requestId,
          data: { id: clone.id, name: clone.name, type: clone.type, bounds: getBounds(clone) },
        };
      });

    case "rename_node":
      if (!nodeId) return Promise.reject(new Error("nodeId is required"));
      return figma.getNodeByIdAsync(nodeId).then(function(node) {
        if (!node) throw new Error("Node not found: " + nodeId);
        node.name = p.name;
        return {
          type: request.type,
          requestId: request.requestId,
          data: { id: node.id, name: node.name },
        };
      });

    case "set_text":
      if (!nodeId) return Promise.reject(new Error("nodeId is required"));
      return figma.getNodeByIdAsync(nodeId).then(function(node) {
        if (!node) throw new Error("Node not found: " + nodeId);
        if (node.type !== "TEXT") throw new Error("Node " + nodeId + " is not a TEXT node");
        var fontName = typeof node.fontName === "symbol"
          ? { family: "Inter", style: "Regular" }
          : node.fontName;
        return figma.loadFontAsync(fontName).then(function() {
          node.characters = p.text;
          figma.commitUndo();
          return {
            type: request.type,
            requestId: request.requestId,
            data: { id: node.id, name: node.name, characters: node.characters },
          };
        });
      });

    case "delete_nodes": {
      if (nodeIds.length === 0) return Promise.reject(new Error("nodeIds is required"));
      var results = [];
      var chain = Promise.resolve();
      nodeIds.forEach(function(nid) {
        chain = chain.then(function() {
          return figma.getNodeByIdAsync(nid).then(function(n) {
            if (!n) { results.push({ nodeId: nid, error: "Node not found" }); return; }
            n.remove();
            results.push({ nodeId: nid, deleted: true });
          });
        });
      });
      return chain.then(function() {
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { results: results } };
      });
    }

    case "set_visible": {
      if (nodeIds.length === 0) return Promise.reject(new Error("nodeIds is required"));
      var visResults = [];
      var visChain = Promise.resolve();
      nodeIds.forEach(function(nid) {
        visChain = visChain.then(function() {
          return figma.getNodeByIdAsync(nid).then(function(n) {
            if (!n || !("visible" in n)) { visResults.push({ nodeId: nid, error: "Node not found" }); return; }
            n.visible = p.visible;
            visResults.push({ nodeId: nid, visible: n.visible });
          });
        });
      });
      return visChain.then(function() {
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { results: visResults } };
      });
    }

    case "create_frame":
      return getParentNode(p.parentId).then(function(parent) {
        var frame = figma.createFrame();
        frame.resize(p.width || 100, p.height || 100);
        frame.x = p.x != null ? p.x : 0;
        frame.y = p.y != null ? p.y : 0;
        if (p.name) frame.name = p.name;
        if (p.fillColor) frame.fills = [makeSolidPaint(p.fillColor)];
        applyAutoLayout(frame, p);
        parent.appendChild(frame);
        figma.commitUndo();
        return {
          type: request.type,
          requestId: request.requestId,
          data: { id: frame.id, name: frame.name, type: frame.type, bounds: getBounds(frame) },
        };
      });

    case "create_text": {
      var fontFamily = p.fontFamily || "Inter";
      var fontStyle = p.fontStyle || "Regular";
      return figma.loadFontAsync({ family: fontFamily, style: fontStyle }).then(function() {
        return getParentNode(p.parentId).then(function(parent) {
          var textNode = figma.createText();
          textNode.fontName = { family: fontFamily, style: fontStyle };
          if (p.fontSize != null) textNode.fontSize = Number(p.fontSize);
          textNode.characters = p.text || "";
          textNode.x = p.x != null ? p.x : 0;
          textNode.y = p.y != null ? p.y : 0;
          if (p.name) textNode.name = p.name;
          if (p.fillColor) textNode.fills = [makeSolidPaint(p.fillColor)];
          parent.appendChild(textNode);
          figma.commitUndo();
          return {
            type: request.type,
            requestId: request.requestId,
            data: { id: textNode.id, name: textNode.name, type: textNode.type, bounds: getBounds(textNode) },
          };
        });
      });
    }

    case "set_fills":
      if (!nodeId) return Promise.reject(new Error("nodeId is required"));
      return figma.getNodeByIdAsync(nodeId).then(function(node) {
        if (!node || !("fills" in node)) throw new Error("Node does not support fills");
        var newFill = makeSolidPaint(p.color, p.opacity != null ? p.opacity : undefined);
        node.fills = p.mode === "append" ? node.fills.concat([newFill]) : [newFill];
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { id: node.id, name: node.name } };
      });

    case "set_strokes":
      if (!nodeId) return Promise.reject(new Error("nodeId is required"));
      return figma.getNodeByIdAsync(nodeId).then(function(node) {
        if (!node || !("strokes" in node)) throw new Error("Node does not support strokes");
        var newStroke = makeSolidPaint(p.color);
        node.strokes = p.mode === "append" ? node.strokes.concat([newStroke]) : [newStroke];
        if (p.strokeWeight != null) node.strokeWeight = p.strokeWeight;
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { id: node.id, name: node.name } };
      });

    case "set_corner_radius": {
      if (nodeIds.length === 0) return Promise.reject(new Error("nodeIds is required"));
      var radiusResults = [];
      var radiusChain = Promise.resolve();
      nodeIds.forEach(function(nid) {
        radiusChain = radiusChain.then(function() {
          return figma.getNodeByIdAsync(nid).then(function(n) {
            if (!n || !("cornerRadius" in n)) { radiusResults.push({ nodeId: nid, error: "unsupported" }); return; }
            if (p.cornerRadius != null) n.cornerRadius = p.cornerRadius;
            radiusResults.push({ nodeId: nid, cornerRadius: n.cornerRadius });
          });
        });
      });
      return radiusChain.then(function() {
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { results: radiusResults } };
      });
    }

    case "set_auto_layout":
      if (!nodeId) return Promise.reject(new Error("nodeId is required"));
      return figma.getNodeByIdAsync(nodeId).then(function(node) {
        if (!node || node.type !== "FRAME") throw new Error("Node is not a FRAME");
        applyAutoLayout(node, p);
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { id: node.id, name: node.name } };
      });

    case "resize_nodes": {
      if (nodeIds.length === 0) return Promise.reject(new Error("nodeIds is required"));
      var resizeResults = [];
      var resizeChain = Promise.resolve();
      nodeIds.forEach(function(nid) {
        resizeChain = resizeChain.then(function() {
          return figma.getNodeByIdAsync(nid).then(function(n) {
            if (!n || !("resize" in n)) { resizeResults.push({ nodeId: nid, error: "unsupported" }); return; }
            n.resize(p.width != null ? p.width : n.width, p.height != null ? p.height : n.height);
            resizeResults.push({ nodeId: nid, width: n.width, height: n.height });
          });
        });
      });
      return resizeChain.then(function() {
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { results: resizeResults } };
      });
    }

    case "reparent_nodes":
      if (nodeIds.length === 0 || !p.parentId) return Promise.reject(new Error("nodeIds and parentId required"));
      return figma.getNodeByIdAsync(p.parentId).then(function(newParent) {
        if (!newParent || !("appendChild" in newParent)) throw new Error("Parent not found");
        var reparentResults = [];
        var reparentChain = Promise.resolve();
        nodeIds.forEach(function(nid) {
          reparentChain = reparentChain.then(function() {
            return figma.getNodeByIdAsync(nid).then(function(n) {
              if (!n) { reparentResults.push({ nodeId: nid, error: "not found" }); return; }
              newParent.appendChild(n);
              reparentResults.push({ nodeId: nid, newParentId: p.parentId });
            });
          });
        });
        return reparentChain.then(function() {
          figma.commitUndo();
          return { type: request.type, requestId: request.requestId, data: { results: reparentResults } };
        });
      });

    case "move_nodes": {
      if (nodeIds.length === 0) return Promise.reject(new Error("nodeIds is required"));
      var moveResults = [];
      var moveChain = Promise.resolve();
      nodeIds.forEach(function(nid) {
        moveChain = moveChain.then(function() {
          return figma.getNodeByIdAsync(nid).then(function(n) {
            if (!n || !("x" in n)) { moveResults.push({ nodeId: nid, error: "unsupported" }); return; }
            if (p.x != null) n.x = p.x;
            if (p.y != null) n.y = p.y;
            moveResults.push({ nodeId: nid, x: n.x, y: n.y });
          });
        });
      });
      return moveChain.then(function() {
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { results: moveResults } };
      });
    }

    case "create_rectangle":
      return getParentNode(p.parentId).then(function(parent) {
        var rect = figma.createRectangle();
        rect.resize(p.width || 100, p.height || 100);
        rect.x = p.x != null ? p.x : 0;
        rect.y = p.y != null ? p.y : 0;
        if (p.name) rect.name = p.name;
        if (p.fillColor) rect.fills = [makeSolidPaint(p.fillColor)];
        if (p.cornerRadius != null) rect.cornerRadius = p.cornerRadius;
        parent.appendChild(rect);
        figma.commitUndo();
        return {
          type: request.type,
          requestId: request.requestId,
          data: { id: rect.id, name: rect.name, type: rect.type, bounds: getBounds(rect) },
        };
      });

    case "create_ellipse":
      return getParentNode(p.parentId).then(function(parent) {
        var ellipse = figma.createEllipse();
        ellipse.resize(p.width || 100, p.height || 100);
        ellipse.x = p.x != null ? p.x : 0;
        ellipse.y = p.y != null ? p.y : 0;
        if (p.name) ellipse.name = p.name;
        if (p.fillColor) ellipse.fills = [makeSolidPaint(p.fillColor)];
        parent.appendChild(ellipse);
        figma.commitUndo();
        return {
          type: request.type,
          requestId: request.requestId,
          data: { id: ellipse.id, name: ellipse.name, type: ellipse.type, bounds: getBounds(ellipse) },
        };
      });

    case "import_image":
      if (!p.imageData) return Promise.reject(new Error("imageData (base64) is required"));
      return getParentNode(p.parentId).then(function(parent) {
        var image = figma.createImage(base64ToBytes(p.imageData));
        var imageRect = figma.createRectangle();
        imageRect.resize(p.width || 200, p.height || 200);
        imageRect.x = p.x != null ? p.x : 0;
        imageRect.y = p.y != null ? p.y : 0;
        if (p.name) imageRect.name = p.name;
        imageRect.fills = [{ type: "IMAGE", imageHash: image.hash, scaleMode: p.scaleMode || "FILL" }];
        parent.appendChild(imageRect);
        figma.commitUndo();
        return {
          type: request.type,
          requestId: request.requestId,
          data: { id: imageRect.id, name: imageRect.name, type: imageRect.type, bounds: getBounds(imageRect) },
        };
      });

    case "create_section": {
      var section = figma.createSection();
      if (p.name) section.name = p.name;
      if (p.x != null) section.x = p.x;
      if (p.y != null) section.y = p.y;
      if (p.width != null || p.height != null) {
        section.resizeWithoutConstraints(p.width || section.width, p.height || section.height);
      }
      figma.commitUndo();
      return Promise.resolve({
        type: request.type,
        requestId: request.requestId,
        data: { id: section.id, name: section.name, type: section.type, bounds: getBounds(section) },
      });
    }

    case "set_opacity":
      return forEachNodeId(nodeIds, function(n, nid, results) {
        if (!n || !("opacity" in n)) { results.push({ nodeId: nid, error: "unsupported" }); return; }
        n.opacity = p.opacity;
        results.push({ nodeId: nid, opacity: n.opacity });
      }).then(function(results) {
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { results: results } };
      });

    case "lock_nodes":
    case "unlock_nodes": {
      var locked = request.type === "lock_nodes";
      return forEachNodeId(nodeIds, function(n, nid, results) {
        if (!n || !("locked" in n)) { results.push({ nodeId: nid, error: "unsupported" }); return; }
        n.locked = locked;
        results.push({ nodeId: nid, locked: n.locked });
      }).then(function(results) {
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { results: results } };
      });
    }

    case "rotate_nodes":
      return forEachNodeId(nodeIds, function(n, nid, results) {
        if (!n || !("rotation" in n)) { results.push({ nodeId: nid, error: "unsupported" }); return; }
        n.rotation = p.rotation != null ? p.rotation : n.rotation;
        results.push({ nodeId: nid, rotation: n.rotation });
      }).then(function(results) {
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { results: results } };
      });

    case "navigate_to_page":
      return resolvePage(p).then(function(page) {
        return figma.setCurrentPageAsync(page).then(function() {
          return { type: request.type, requestId: request.requestId, data: { id: page.id, name: page.name } };
        });
      });

    case "group_nodes":
      if (nodeIds.length === 0) return Promise.reject(new Error("nodeIds is required"));
      return Promise.all(nodeIds.map(function(id) { return figma.getNodeByIdAsync(id); })).then(function(nodes) {
        var valid = [];
        for (var gi = 0; gi < nodes.length; gi++) {
          if (nodes[gi] && nodes[gi].type !== "DOCUMENT" && nodes[gi].type !== "PAGE") valid.push(nodes[gi]);
        }
        if (valid.length === 0) throw new Error("No valid scene nodes found");
        var groupParent = valid[0].parent;
        if (!groupParent) throw new Error("Nodes must have a parent");
        var group = figma.group(valid, groupParent);
        if (p.name) group.name = p.name;
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { id: group.id, name: group.name, type: group.type } };
      });

    case "ungroup_nodes":
      return forEachNodeId(nodeIds, function(n, nid, results) {
        if (!n || n.type !== "GROUP") { results.push({ nodeId: nid, error: "not a GROUP" }); return; }
        var parent = n.parent;
        if (!parent) { results.push({ nodeId: nid, error: "no parent" }); return; }
        var index = parent.children.indexOf(n);
        var childIds = [];
        var children = n.children.slice();
        for (var ui = 0; ui < children.length; ui++) {
          parent.insertChild(index + ui, children[ui]);
          childIds.push(children[ui].id);
        }
        n.remove();
        results.push({ nodeId: nid, childIds: childIds });
      }).then(function(results) {
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { results: results } };
      });

    case "swap_component":
      if (!nodeId) return Promise.reject(new Error("nodeId is required"));
      if (!p.componentId) return Promise.reject(new Error("componentId is required"));
      return Promise.all([
        figma.getNodeByIdAsync(nodeId),
        figma.getNodeByIdAsync(p.componentId),
      ]).then(function(pair) {
        var instance = pair[0];
        var component = pair[1];
        if (!instance || instance.type !== "INSTANCE") throw new Error("Node " + nodeId + " is not an INSTANCE");
        if (!component || component.type !== "COMPONENT") throw new Error("Component not found: " + p.componentId);
        instance.mainComponent = component;
        figma.commitUndo();
        return {
          type: request.type,
          requestId: request.requestId,
          data: { id: instance.id, name: instance.name, componentId: component.id, componentName: component.name },
        };
      });

    case "detach_instance":
      return forEachNodeId(nodeIds, function(n, nid, results) {
        if (!n || n.type !== "INSTANCE") { results.push({ nodeId: nid, error: "not an INSTANCE" }); return; }
        var frame = n.detachInstance();
        results.push({ nodeId: nid, newId: frame.id, name: frame.name });
      }).then(function(results) {
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { results: results } };
      });

    case "find_replace_text": {
      if (!p.find) return Promise.reject(new Error("find is required"));
      if (p.replace === undefined) return Promise.reject(new Error("replace is required"));
      var textRootId = request.nodeIds && request.nodeIds[0];
      return figma.getNodeByIdAsync(textRootId || figma.currentPage.id).then(function(root) {
        if (!root) throw new Error("Root node not found");
        var textNodes = [];
        collectTextNodes(root, textNodes);
        var replaceResults = [];
        var replaceChain = Promise.resolve();
        textNodes.forEach(function(tn) {
          replaceChain = replaceChain.then(function() {
            var originalText = tn.characters;
            var newText = p.useRegex
              ? originalText.replace(new RegExp(p.find, p.regexFlags || "g"), p.replace)
              : originalText.split(p.find).join(p.replace);
            if (newText === originalText) return;
            return figma.getNodeByIdAsync(tn.id).then(function(textNode) {
              if (!textNode || textNode.type !== "TEXT") return;
              var fontName = typeof textNode.fontName === "symbol"
                ? { family: "Inter", style: "Regular" }
                : textNode.fontName;
              return figma.loadFontAsync(fontName).then(function() {
                textNode.characters = newText;
                replaceResults.push({ nodeId: textNode.id, nodeName: textNode.name, replaced: true });
              });
            });
          });
        });
        return replaceChain.then(function() {
          figma.commitUndo();
          return { type: request.type, requestId: request.requestId, data: { count: replaceResults.length, results: replaceResults } };
        });
      });
    }

    case "add_page": {
      var newPage = figma.createPage();
      if (p.name) newPage.name = p.name;
      if (p.index != null) figma.root.insertChild(Number(p.index), newPage);
      figma.commitUndo();
      return Promise.resolve({
        type: request.type,
        requestId: request.requestId,
        data: { id: newPage.id, name: newPage.name, index: figma.root.children.indexOf(newPage) },
      });
    }

    case "delete_page":
      return resolvePage(p).then(function(page) {
        if (figma.root.children.length <= 1) throw new Error("Cannot delete the only page in the document");
        var deleted = { id: page.id, name: page.name };
        page.remove();
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: deleted };
      });

    case "rename_page":
      if (!p.newName) return Promise.reject(new Error("newName is required"));
      return resolvePage(p).then(function(page) {
        var oldName = page.name;
        page.name = p.newName;
        figma.commitUndo();
        return {
          type: request.type,
          requestId: request.requestId,
          data: { id: page.id, oldName: oldName, newName: page.name },
        };
      });

    case "reorder_nodes":
      if (!nodeId || p.index == null) return Promise.reject(new Error("nodeId and index are required"));
      return figma.getNodeByIdAsync(nodeId).then(function(node) {
        if (!node || !node.parent) throw new Error("Node not found or has no parent");
        node.parent.insertChild(Number(p.index), node);
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { id: node.id, index: p.index } };
      });

    case "rasterize_nodes": {
      var scale = Number(p.scale || 2);
      var replaceMode = p.replaceMode || "hide";
      var backupSuffix = p.backupSuffix || "__source";
      var rasterSuffix = p.rasterSuffix || "__raster";
      if (["hide", "delete", "keep"].indexOf(replaceMode) < 0) {
        return Promise.reject(new Error("replaceMode must be hide, delete, or keep"));
      }
      var rasterResults = [];
      var rasterChain = Promise.resolve();
      nodeIds.forEach(function(nid) {
        rasterChain = rasterChain.then(function() {
          return figma.getNodeByIdAsync(nid).then(function(node) {
            if (!node || node.type === "DOCUMENT" || node.type === "PAGE") {
              rasterResults.push({ nodeId: nid, error: "not rasterizable" });
              return;
            }
            var parent = node.parent;
            if (!parent || !("insertChild" in parent)) {
              rasterResults.push({ nodeId: nid, error: "invalid parent" });
              return;
            }
            var renderBounds = node.absoluteRenderBounds || node.absoluteBoundingBox;
            if (!renderBounds || renderBounds.width <= 0 || renderBounds.height <= 0) {
              rasterResults.push({ nodeId: nid, error: "no render bounds" });
              return;
            }
            return exportTrackmanNodeAsset(node, "PNG", scale > 0 ? scale : 2).then(function(result) {
              var image = figma.createImage(result.bytes);
              var rect = figma.createRectangle();
              var parentBounds = parent.type === "PAGE" ? { x: 0, y: 0 } : (parent.absoluteBoundingBox || { x: 0, y: 0 });
              var originalName = node.name;
              rect.name = p.name || (replaceMode === "keep" ? originalName + rasterSuffix : originalName);
              rect.resize(Math.max(1, renderBounds.width), Math.max(1, renderBounds.height));
              rect.x = renderBounds.x - parentBounds.x;
              rect.y = renderBounds.y - parentBounds.y;
              rect.fills = [{ type: "IMAGE", imageHash: image.hash, scaleMode: "FILL" }];
              rect.strokes = [];
              var index = parent.children.indexOf(node);
              parent.insertChild(index >= 0 ? index + 1 : parent.children.length, rect);
              if (replaceMode === "hide") {
                node.name = originalName + backupSuffix;
                node.visible = false;
              } else if (replaceMode === "delete") {
                node.remove();
              }
              rasterResults.push({
                nodeId: nid,
                originalName: originalName,
                rasterNodeId: rect.id,
                rasterName: rect.name,
                replaceMode: replaceMode,
                bounds: getBounds(rect),
                bytes: result.bytes.length,
              });
            });
          });
        });
      });
      return rasterChain.then(function() {
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { results: rasterResults } };
      });
    }

    case "set_blend_mode":
      return forEachNodeId(nodeIds, function(n, nid, results) {
        if (!n || !("blendMode" in n)) { results.push({ nodeId: nid, error: "unsupported" }); return; }
        n.blendMode = p.blendMode;
        results.push({ nodeId: nid, blendMode: n.blendMode });
      }).then(function(results) {
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { results: results } };
      });

    case "set_constraints":
      return forEachNodeId(nodeIds, function(n, nid, results) {
        if (!n || !("constraints" in n)) { results.push({ nodeId: nid, error: "unsupported" }); return; }
        var updated = { horizontal: n.constraints.horizontal, vertical: n.constraints.vertical };
        if (p.horizontal) updated.horizontal = p.horizontal;
        if (p.vertical) updated.vertical = p.vertical;
        n.constraints = updated;
        results.push({ nodeId: nid, constraints: n.constraints });
      }).then(function(results) {
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { results: results } };
      });

    case "batch_rename_nodes":
      return forEachNodeId(nodeIds, function(n, nid, results) {
        if (!n) { results.push({ nodeId: nid, error: "not found" }); return; }
        var oldName = n.name;
        var newName = oldName;
        if (p.find !== undefined && p.replace !== undefined) {
          newName = p.useRegex
            ? oldName.replace(new RegExp(p.find, p.regexFlags || "g"), p.replace)
            : oldName.split(p.find).join(p.replace);
        }
        if (p.prefix) newName = p.prefix + newName;
        if (p.suffix) newName = newName + p.suffix;
        n.name = newName;
        results.push({ nodeId: nid, oldName: oldName, name: newName });
      }).then(function(results) {
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { results: results } };
      });

    case "create_component":
      if (!nodeId) return Promise.reject(new Error("nodeId is required"));
      return figma.getNodeByIdAsync(nodeId).then(function(node) {
        if (!node) throw new Error("Node not found: " + nodeId);
        if (node.type !== "FRAME") throw new Error("Node " + nodeId + " is not a FRAME");
        var parent = node.parent;
        var index = parent.children.indexOf(node);
        var component = figma.createComponent();
        component.name = p.name || node.name;
        component.resize(node.width, node.height);
        component.x = node.x;
        component.y = node.y;
        if ("fills" in node) component.fills = node.fills;
        if ("strokes" in node) component.strokes = node.strokes;
        if (node.layoutMode && node.layoutMode !== "NONE") {
          component.layoutMode = node.layoutMode;
          component.paddingTop = node.paddingTop;
          component.paddingRight = node.paddingRight;
          component.paddingBottom = node.paddingBottom;
          component.paddingLeft = node.paddingLeft;
          component.itemSpacing = node.itemSpacing;
        }
        var children = node.children.slice();
        for (var ci = 0; ci < children.length; ci++) component.appendChild(children[ci]);
        parent.insertChild(index, component);
        node.remove();
        figma.commitUndo();
        return {
          type: request.type,
          requestId: request.requestId,
          data: { id: component.id, name: component.name, type: component.type, bounds: getBounds(component) },
        };
      });

    default:
      return Promise.resolve(null);
  }
}

function handleMcpWriteStyleRequest(request) {
  var p = request.params || {};
  var nodeId = request.nodeIds && request.nodeIds[0];

  switch (request.type) {
    case "create_paint_style":
      if (!p.name) return Promise.reject(new Error("name is required"));
      if (!p.color) return Promise.reject(new Error("color is required"));
      return figma.getLocalPaintStylesAsync().then(function(styles) {
        for (var i = 0; i < styles.length; i++) {
          if (styles[i].name === p.name) {
            return { type: request.type, requestId: request.requestId, data: { id: styles[i].id, name: styles[i].name } };
          }
        }
        var style = figma.createPaintStyle();
        style.name = p.name;
        style.paints = [makeSolidPaint(p.color)];
        if (p.description) style.description = p.description;
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { id: style.id, name: style.name } };
      });

    case "create_text_style": {
      if (!p.name) return Promise.reject(new Error("name is required"));
      var family = p.fontFamily || "Inter";
      var fontStyle = p.fontStyle || "Regular";
      return figma.getLocalTextStylesAsync().then(function(styles) {
        for (var ti = 0; ti < styles.length; ti++) {
          if (styles[ti].name === p.name) {
            return { type: request.type, requestId: request.requestId, data: { id: styles[ti].id, name: styles[ti].name } };
          }
        }
        return figma.loadFontAsync({ family: family, style: fontStyle }).then(function() {
          var textStyle = figma.createTextStyle();
          textStyle.name = p.name;
          textStyle.fontName = { family: family, style: fontStyle };
          if (p.fontSize != null) textStyle.fontSize = Number(p.fontSize);
          if (p.description) textStyle.description = p.description;
          figma.commitUndo();
          return { type: request.type, requestId: request.requestId, data: { id: textStyle.id, name: textStyle.name } };
        });
      });
    }

    case "create_effect_style": {
      if (!p.name) return Promise.reject(new Error("name is required"));
      var effectType = p.type || "DROP_SHADOW";
      var effect;
      if (effectType === "LAYER_BLUR" || effectType === "BACKGROUND_BLUR") {
        effect = { type: effectType, radius: Number(p.radius != null ? p.radius : 4), visible: true };
      } else {
        var shadowRgb = hexToRgb(p.color || "#000000");
        effect = {
          type: effectType,
          color: { r: shadowRgb.r, g: shadowRgb.g, b: shadowRgb.b, a: p.opacity != null ? Number(p.opacity) : 0.25 },
          offset: { x: Number(p.offsetX != null ? p.offsetX : 0), y: Number(p.offsetY != null ? p.offsetY : 4) },
          radius: Number(p.radius != null ? p.radius : 8),
          spread: Number(p.spread != null ? p.spread : 0),
          visible: true,
          blendMode: "NORMAL",
        };
      }
      return figma.getLocalEffectStylesAsync().then(function(styles) {
        for (var ei = 0; ei < styles.length; ei++) {
          if (styles[ei].name === p.name) {
            return { type: request.type, requestId: request.requestId, data: { id: styles[ei].id, name: styles[ei].name } };
          }
        }
        var effectStyle = figma.createEffectStyle();
        effectStyle.name = p.name;
        effectStyle.effects = [effect];
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { id: effectStyle.id, name: effectStyle.name } };
      });
    }

    case "update_paint_style":
      if (!p.styleId) return Promise.reject(new Error("styleId is required"));
      return figma.getStyleByIdAsync(p.styleId).then(function(style) {
        if (!style) throw new Error("Style not found: " + p.styleId);
        if (style.type !== "PAINT") throw new Error("Style is not a paint style");
        if (p.name) style.name = p.name;
        if (p.color) style.paints = [makeSolidPaint(p.color)];
        if (p.description != null) style.description = p.description;
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { id: style.id, name: style.name } };
      });

    case "delete_style":
      if (!p.styleId) return Promise.reject(new Error("styleId is required"));
      return figma.getStyleByIdAsync(p.styleId).then(function(style) {
        if (!style) throw new Error("Style not found: " + p.styleId);
        style.remove();
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { styleId: p.styleId, deleted: true } };
      });

    case "apply_style_to_node":
      if (!nodeId) return Promise.reject(new Error("nodeId is required"));
      if (!p.styleId) return Promise.reject(new Error("styleId is required"));
      return Promise.all([
        figma.getNodeByIdAsync(nodeId),
        figma.getStyleByIdAsync(p.styleId),
      ]).then(function(pair) {
        var node = pair[0];
        var style = pair[1];
        if (!node) throw new Error("Node not found: " + nodeId);
        if (!style) throw new Error("Style not found: " + p.styleId);
        var target = p.target || "fill";
        if (style.type === "PAINT") {
          if (target === "stroke") {
            if (!("strokeStyleId" in node)) throw new Error("Node does not support stroke styles");
            return node.setStrokeStyleIdAsync(p.styleId).then(function() {
              figma.commitUndo();
              return { type: request.type, requestId: request.requestId, data: { id: node.id, name: node.name, styleId: p.styleId, styleType: style.type } };
            });
          }
          if (!("fillStyleId" in node)) throw new Error("Node does not support fill styles");
          return node.setFillStyleIdAsync(p.styleId).then(function() {
            figma.commitUndo();
            return { type: request.type, requestId: request.requestId, data: { id: node.id, name: node.name, styleId: p.styleId, styleType: style.type } };
          });
        }
        if (style.type === "TEXT" && "setTextStyleIdAsync" in node) {
          return node.setTextStyleIdAsync(p.styleId).then(function() {
            figma.commitUndo();
            return { type: request.type, requestId: request.requestId, data: { id: node.id, name: node.name, styleId: p.styleId, styleType: style.type } };
          });
        }
        if (style.type === "EFFECT" && "setEffectStyleIdAsync" in node) {
          return node.setEffectStyleIdAsync(p.styleId).then(function() {
            figma.commitUndo();
            return { type: request.type, requestId: request.requestId, data: { id: node.id, name: node.name, styleId: p.styleId, styleType: style.type } };
          });
        }
        throw new Error("Unsupported style type for node: " + style.type);
      });

    case "set_effects":
      if (!nodeId) return Promise.reject(new Error("nodeId is required"));
      if (!Array.isArray(p.effects)) return Promise.reject(new Error("effects array is required"));
      return figma.getNodeByIdAsync(nodeId).then(function(node) {
        if (!node || !("effects" in node)) throw new Error("Node does not support effects");
        node.effects = p.effects.map(mapEffectInput);
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { id: node.id, name: node.name, effectCount: node.effects.length } };
      });

    case "bind_variable_to_node":
      if (!nodeId) return Promise.reject(new Error("nodeId is required"));
      if (!p.variableId) return Promise.reject(new Error("variableId is required"));
      if (!p.field) return Promise.reject(new Error("field is required"));
      return Promise.all([
        figma.getNodeByIdAsync(nodeId),
        figma.variables.getVariableByIdAsync(p.variableId),
      ]).then(function(pair) {
        var bindNode = pair[0];
        var variable = pair[1];
        if (!bindNode) throw new Error("Node not found: " + nodeId);
        if (!variable) throw new Error("Variable not found: " + p.variableId);
        if (p.field === "fillColor" && "fills" in bindNode) {
          var fills = bindNode.fills.slice();
          var baseFill = fills.length > 0 ? fills[0] : makeSolidPaint("#000000");
          bindNode.fills = [figma.variables.setBoundVariableForPaint(baseFill, "color", variable)];
        } else if (p.field === "strokeColor" && "strokes" in bindNode) {
          var strokes = bindNode.strokes.slice();
          var baseStroke = strokes.length > 0 ? strokes[0] : makeSolidPaint("#000000");
          bindNode.strokes = [figma.variables.setBoundVariableForPaint(baseStroke, "color", variable)];
        } else if (p.field in bindNode && typeof bindNode.setBoundVariable === "function") {
          bindNode.setBoundVariable(p.field, variable);
        } else {
          throw new Error("Node does not support field: " + p.field);
        }
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { id: bindNode.id, name: bindNode.name, variableId: p.variableId, field: p.field } };
      });

    default:
      return Promise.resolve(null);
  }
}

function handleMcpWriteVariableRequest(request) {
  var p = request.params || {};

  switch (request.type) {
    case "create_variable_collection":
      if (!p.name) return Promise.reject(new Error("name is required"));
      var collection = figma.variables.createVariableCollection(p.name);
      if (p.initialModeName && collection.modes.length > 0) {
        collection.renameMode(collection.modes[0].modeId, p.initialModeName);
      }
      figma.commitUndo();
      return Promise.resolve({
        type: request.type,
        requestId: request.requestId,
        data: {
          id: collection.id,
          name: collection.name,
          modes: collection.modes.map(function(mode) { return { modeId: mode.modeId, name: mode.name }; }),
        },
      });

    case "add_variable_mode":
      if (!p.collectionId) return Promise.reject(new Error("collectionId is required"));
      if (!p.modeName) return Promise.reject(new Error("modeName is required"));
      return figma.variables.getVariableCollectionByIdAsync(p.collectionId).then(function(coll) {
        if (!coll) throw new Error("Collection not found: " + p.collectionId);
        var modeId = coll.addMode(p.modeName);
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { collectionId: p.collectionId, modeId: modeId, modeName: p.modeName } };
      });

    case "create_variable":
      if (!p.name) return Promise.reject(new Error("name is required"));
      if (!p.collectionId) return Promise.reject(new Error("collectionId is required"));
      if (!p.type) return Promise.reject(new Error("type is required"));
      return figma.variables.getVariableCollectionByIdAsync(p.collectionId).then(function(coll) {
        if (!coll) throw new Error("Collection not found: " + p.collectionId);
        var variable = figma.variables.createVariable(p.name, coll, p.type);
        if (p.value != null && coll.modes.length > 0) {
          variable.setValueForMode(coll.modes[0].modeId, parseVariableValue(p.type, p.value));
        }
        figma.commitUndo();
        return {
          type: request.type,
          requestId: request.requestId,
          data: { id: variable.id, name: variable.name, resolvedType: variable.resolvedType, collectionId: p.collectionId },
        };
      });

    case "set_variable_value":
      if (!p.variableId) return Promise.reject(new Error("variableId is required"));
      if (!p.modeId) return Promise.reject(new Error("modeId is required"));
      if (p.value == null) return Promise.reject(new Error("value is required"));
      return figma.variables.getVariableByIdAsync(p.variableId).then(function(variable) {
        if (!variable) throw new Error("Variable not found: " + p.variableId);
        variable.setValueForMode(p.modeId, parseVariableValue(variable.resolvedType, p.value));
        figma.commitUndo();
        return { type: request.type, requestId: request.requestId, data: { variableId: variable.id, name: variable.name, modeId: p.modeId } };
      });

    case "delete_variable":
      if (p.variableId) {
        return figma.variables.getVariableByIdAsync(p.variableId).then(function(variable) {
          if (!variable) throw new Error("Variable not found: " + p.variableId);
          variable.remove();
          figma.commitUndo();
          return { type: request.type, requestId: request.requestId, data: { variableId: p.variableId, deleted: true } };
        });
      }
      if (p.collectionId) {
        return figma.variables.getVariableCollectionByIdAsync(p.collectionId).then(function(coll) {
          if (!coll) throw new Error("Collection not found: " + p.collectionId);
          coll.remove();
          figma.commitUndo();
          return { type: request.type, requestId: request.requestId, data: { collectionId: p.collectionId, deleted: true } };
        });
      }
      return Promise.reject(new Error("variableId or collectionId is required"));

    default:
      return Promise.resolve(null);
  }
}

function handleMcpWritePrototypeRequest(request) {
  var p = request.params || {};
  var nodeId = request.nodeIds && request.nodeIds[0];

  switch (request.type) {
    case "set_reactions":
      if (!nodeId) return Promise.reject(new Error("nodeId is required"));
      return figma.getNodeByIdAsync(nodeId).then(function(node) {
        if (!node || !("reactions" in node)) throw new Error("Node does not support reactions");
        var incoming = parseJsonArray(p.reactions).map(buildReactionPayload);
        var current = node.reactions || [];
        var finalReactions = p.mode === "append" ? current.concat(incoming) : incoming;
        return setNodeReactions(node, finalReactions).then(function() {
          figma.commitUndo();
          return { type: request.type, requestId: request.requestId, data: { id: node.id, name: node.name, reactionCount: finalReactions.length } };
        });
      });

    case "remove_reactions":
      if (!nodeId) return Promise.reject(new Error("nodeId is required"));
      return figma.getNodeByIdAsync(nodeId).then(function(node) {
        if (!node || !("reactions" in node)) throw new Error("Node does not support reactions");
        var existing = node.reactions || [];
        var indices = parseJsonArray(p.indices);
        var updated;
        if (p.indices == null || indices.length === 0) {
          updated = [];
        } else {
          updated = [];
          for (var ri = 0; ri < existing.length; ri++) {
            if (indices.indexOf(ri) < 0) updated.push(existing[ri]);
          }
        }
        return setNodeReactions(node, updated).then(function() {
          figma.commitUndo();
          return {
            type: request.type,
            requestId: request.requestId,
            data: { id: node.id, name: node.name, removed: existing.length - updated.length, reactionCount: updated.length },
          };
        });
      });

    default:
      return Promise.resolve(null);
  }
}

function handleMcpRequest(request) {
  return handleMcpReadRequest(request).then(function(result) {
    if (result) return result;
    return handleMcpStyleReadRequest(request);
  }).then(function(result) {
    if (result) return result;
    return handleMcpExportRequest(request);
  }).then(function(result) {
    if (result) return result;
    return handleMcpWriteRequest(request);
  }).then(function(result) {
    if (result) return result;
    return handleMcpWriteStyleRequest(request);
  }).then(function(result) {
    if (result) return result;
    return handleMcpWriteVariableRequest(request);
  }).then(function(result) {
    if (result) return result;
    return handleMcpWritePrototypeRequest(request);
  });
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
  var chain = isTrackmanRequest(request.type)
    ? handleTrackManRequest(request)
    : handleMcpRequest(request);

  return chain.then(function(result) {
    if (result === null || result === undefined) {
      throw new Error("Unknown request type: " + request.type);
    }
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
