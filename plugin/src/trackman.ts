import { exportNodeBytes } from "./export-node-bytes";

const REST_EXPORT_SETTINGS = { format: "JSON_REST_V1" } as const;
const EXPORT_TIMEOUT_MS = 30000;

type RestPayload = {
  document?: any;
  components?: Record<string, any>;
  componentSets?: Record<string, any>;
  styles?: Record<string, any>;
  schemaVersion?: number;
};

const isExportableNode = (node: any) =>
  node && node.type !== "DOCUMENT" && node.type !== "PAGE";

const mergeMap = (target: Record<string, any>, source?: Record<string, any>) => {
  if (!source) return;
  for (const key in source) {
    if (Object.prototype.hasOwnProperty.call(source, key)) target[key] = source[key];
  }
};

const exportRestNode = async (node: any): Promise<RestPayload> => {
  if (!isExportableNode(node)) throw new Error("Node " + (node && node.id ? node.id : "") + " is not exportable");
  return await node.exportAsync(REST_EXPORT_SETTINGS);
};

const getNodesByIds = async (nodeIds: string[]) => {
  const nodes = await Promise.all(nodeIds.map((id) => figma.getNodeByIdAsync(id)));
  return nodes.filter(isExportableNode);
};

const getContainingPage = (node: BaseNode): PageNode => {
  let current: BaseNode | null = node;
  while (current && current.type !== "PAGE") {
    current = current.parent;
  }
  if (!current || current.type !== "PAGE") {
    throw new Error("Node " + (node && "id" in node ? node.id : "") + " is not inside a page");
  }
  return current;
};

const findDescendantByName = (root: BaseNode & ChildrenMixin, name: string): SceneNode | null => {
  const stack: BaseNode[] = [...root.children];
  while (stack.length > 0) {
    const node = stack.pop();
    if (!node) continue;
    if ("children" in node && Array.isArray((node as ChildrenMixin).children)) {
      stack.push(...(node as ChildrenMixin).children);
    }
    if (isExportableNode(node) && node.name === name) return node as SceneNode;
  }
  return null;
};

const findPageByName = (pageName: string): PageNode | null => {
  const page = figma.root.children.find(
    (child) => child.type === "PAGE" && child.name === pageName,
  );
  return page && page.type === "PAGE" ? page : null;
};

const findNodeByPath = async (path: string): Promise<SceneNode | null> => {
  const segments = path.split("/").filter((segment) => segment.length > 0);
  if (segments.length === 0) return null;

  const page = findPageByName(segments[0]);
  if (!page) return null;

  await page.loadAsync();

  let current: BaseNode & ChildrenMixin = page;
  for (let index = 1; index < segments.length; index += 1) {
    const segment = segments[index];
    const next = current.children.find((child) => child.name === segment);
    if (!next || !isExportableNode(next)) {
      if (index === segments.length - 1) {
        return findDescendantByName(page, segment);
      }
      return null;
    }
    current = next;
  }

  return isExportableNode(current) ? (current as SceneNode) : null;
};

const findNodesByPaths = async (paths: string[]): Promise<SceneNode[]> => {
  const nodes: SceneNode[] = [];
  const seen = new Set<string>();

  for (const path of paths) {
    const node = await findNodeByPath(path);
    if (!node || seen.has(node.id)) continue;
    seen.add(node.id);
    nodes.push(node);
  }

  return nodes;
};

const getDefaultExportNodes = () => figma.currentPage.children.filter(isExportableNode);

const withExportTimeout = async <T>(promise: Promise<T>, label: string, timeoutMs = EXPORT_TIMEOUT_MS): Promise<T> =>
  await Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    }),
  ]);

const getVisibleImageFill = (node: SceneNode): ImagePaint | null => {
  if (!("fills" in node) || !Array.isArray(node.fills)) return null;
  for (const fill of node.fills) {
    if (fill.type === "IMAGE" && fill.visible !== false && fill.imageHash) {
      return fill;
    }
  }
  return null;
};

const hasRasterizePngSuffix = (name: string | undefined): boolean =>
  !!name && (name.endsWith("_png9") || name.endsWith("_png"));

const isButtonBackgroundLayerName = (name: string | undefined): boolean =>
  name === "bg_png" || name === "bg";

const shouldRasterizeAsPng = (node: SceneNode): boolean => hasRasterizePngSuffix(node.name);

const exportTrackmanNodeAsset = async (node: SceneNode, format: "PNG" | "SVG", scale: number): Promise<{ bytes: Uint8Array; method: string }> => {
  if (format === "SVG") {
    const bytes = await withExportTimeout(node.exportAsync({ format: "SVG" }), `svg:${node.id}`);
    return { bytes, method: "svg" };
  }

  if (!shouldRasterizeAsPng(node)) {
    const imageFill = getVisibleImageFill(node);
    if (imageFill?.imageHash) {
      try {
        const bytes = await withExportTimeout(
          figma.getImageByHashAsync(imageFill.imageHash),
          `imageHash:${node.id}`,
        );
        if (bytes.length >= 32) {
          return { bytes, method: "imageHash" };
        }
      } catch (error) {
        console.warn("[trackman] imageHash export failed, falling back", node.id, error);
      }
    }
  }

  const settings: ExportSettingsPNG = {
    format: "PNG",
    constraint: { type: "SCALE", value: scale > 0 ? scale : 1 },
  };

  if (shouldRasterizeAsPng(node) || node.type === "GROUP" || node.type === "BOOLEAN_OPERATION" || node.type === "VECTOR") {
    if (isButtonBackgroundLayerName(node.name)) {
      try {
        const bytes = await withExportTimeout(node.exportAsync(settings), `direct:${node.id}`);
        return { bytes, method: "direct" };
      } catch (error) {
        console.warn("[trackman] direct bg_png export failed, trying clone frame", node.id, error);
        const bytes = await withExportTimeout(exportNodeBytes(node, settings), `clone:${node.id}`);
        return { bytes, method: "clone" };
      }
    }

    const bytes = await withExportTimeout(exportNodeBytes(node, settings), `clone:${node.id}`);
    return { bytes, method: "clone" };
  }

  try {
    const bytes = await withExportTimeout(node.exportAsync(settings), `direct:${node.id}`);
    return { bytes, method: "direct" };
  } catch (error) {
    console.warn("[trackman] direct PNG export failed, trying clone frame", node.id, error);
  }

  const bytes = await withExportTimeout(exportNodeBytes(node, settings), `clone:${node.id}`);
  return { bytes, method: "clone" };
};

const exportProbe = async (request: any) => {
  const nodeIds: string[] = request.nodeIds && request.nodeIds.length
    ? request.nodeIds
    : request.params && request.params.ids
      ? request.params.ids
      : [];
  if (nodeIds.length === 0) throw new Error("nodeIds is required");

  const timeoutMs = Number(request.params && request.params.timeoutMs ? request.params.timeoutMs : EXPORT_TIMEOUT_MS);
  const format = request.params && request.params.format === "svg" ? "SVG" : "PNG";
  const scale = Number(request.params && request.params.scale ? request.params.scale : 1);
  const results: any[] = [];

  for (const node of await getNodesByIds(nodeIds)) {
    const started = Date.now();
    const imageFill = getVisibleImageFill(node);
    try {
      const { bytes, method } = await exportTrackmanNodeAsset(node, format, scale);
      results.push({
        nodeId: node.id,
        nodeName: node.name,
        nodeType: node.type,
        ok: true,
        method,
        elapsedMs: Date.now() - started,
        byteLength: bytes.length,
        hasImageFill: !!imageFill,
        imageHash: imageFill?.imageHash ?? null,
      });
    } catch (error) {
      results.push({
        nodeId: node.id,
        nodeName: node.name,
        nodeType: node.type,
        ok: false,
        elapsedMs: Date.now() - started,
        hasImageFill: !!imageFill,
        imageHash: imageFill?.imageHash ?? null,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  return { type: request.type, requestId: request.requestId, data: { results, timeoutMs } };
};

const buildFilePayload = async (nodes: any[]) => {
  const components: Record<string, any> = {};
  const componentSets: Record<string, any> = {};
  const styles: Record<string, any> = {};
  let schemaVersion = 0;

  const pageGroups = new Map<string, { page: PageNode; nodes: any[] }>();
  for (const node of nodes) {
    const page = getContainingPage(node);
    const group = pageGroups.get(page.id);
    if (group) {
      group.nodes.push(node);
      continue;
    }
    pageGroups.set(page.id, { page, nodes: [node] });
  }

  const documentChildren: any[] = [];
  for (const { page, nodes: pageNodes } of pageGroups.values()) {
    await page.loadAsync();
    const children: any[] = [];
    for (const node of pageNodes) {
      try {
        const payload = await withExportTimeout(exportRestNode(node), `rest:${node.id}`, 90000);
        if (payload.document) children.push(payload.document);
        mergeMap(components, payload.components);
        mergeMap(componentSets, payload.componentSets);
        mergeMap(styles, payload.styles);
        if (payload.schemaVersion) schemaVersion = payload.schemaVersion;
      } catch (error) {
        console.warn("[trackman] export REST node failed", node.id, error);
      }
    }

    documentChildren.push({
      id: page.id,
      name: page.name,
      type: "CANVAS",
      children,
    });
  }

  return {
    document: {
      id: "0:0",
      name: figma.root.name || "Document",
      type: "DOCUMENT",
      children: documentChildren,
    },
    components,
    componentSets,
    schemaVersion,
    styles,
    name: figma.root.name || "",
    lastModified: new Date().toISOString(),
    thumbnailUrl: "",
    version: "",
    role: "owner",
    editorType: "figma",
    linkAccess: "view",
  };
};

const navigateToPage = async (pageName: string) => {
  const page = findPageByName(pageName);
  if (!page) throw new Error("Page not found: " + pageName);
  await page.loadAsync();
  const previousPageName = figma.currentPage.name;
  await figma.setCurrentPageAsync(page);
  return {
    pageId: page.id,
    pageName: page.name,
    previousPageName,
  };
};

const exportFile = async (request: any) => {
  const requestedIds: string[] = request.nodeIds && request.nodeIds.length
    ? request.nodeIds
    : request.params && request.params.ids
      ? request.params.ids
      : [];
  const requestedPaths: string[] = request.params && request.params.paths
    ? request.params.paths.filter((path: string) => path)
    : [];

  if (requestedPaths.length > 0) {
    const pageNames = new Set<string>();
    for (const path of requestedPaths) {
      const pageName = path.split("/").filter((segment) => segment.length > 0)[0];
      if (pageName) pageNames.add(pageName);
    }
    for (const pageName of pageNames) {
      await navigateToPage(pageName);
    }
  }

  const nodes = requestedPaths.length > 0
    ? await findNodesByPaths(requestedPaths)
    : requestedIds.length > 0
      ? await getNodesByIds(requestedIds)
      : getDefaultExportNodes();

  if (requestedPaths.length > 0 && nodes.length === 0) {
    throw new Error("Cannot find nodes at: " + requestedPaths.join(", "));
  }

  const data = await buildFilePayload(nodes);
  return { type: request.type, requestId: request.requestId, data };
};

const exportNodes = async (request: any) => {
  const nodeIds: string[] = request.nodeIds && request.nodeIds.length
    ? request.nodeIds
    : request.params && request.params.ids
      ? request.params.ids
      : [];
  if (nodeIds.length === 0) throw new Error("nodeIds is required");

  const nodes: Record<string, any> = {};
  for (const node of await getNodesByIds(nodeIds)) {
    const payload = await exportRestNode(node);
    nodes[node.id] = {
      document: payload.document,
      components: payload.components || {},
      componentSets: payload.componentSets || {},
      schemaVersion: payload.schemaVersion || 0,
      styles: payload.styles || {},
    };
  }

  return {
    type: request.type,
    requestId: request.requestId,
    data: {
      name: figma.root.name || "",
      lastModified: new Date().toISOString(),
      thumbnailUrl: "",
      version: "",
      role: "owner",
      nodes,
      editorType: "figma",
      linkAccess: "view",
    },
  };
};

const exportNodeAssets = async (request: any) => {
  const nodeIds: string[] = request.nodeIds && request.nodeIds.length
    ? request.nodeIds
    : request.params && request.params.ids
      ? request.params.ids
      : [];
  if (nodeIds.length === 0) throw new Error("nodeIds is required");

  const requestedFormat = request.params && request.params.format ? request.params.format : "";
  const format = requestedFormat === "svg" || requestedFormat === "SVG"
    ? "SVG"
    : "PNG";
  const scale = Number(request.params && request.params.scale ? request.params.scale : 1);
  const exports: any[] = [];

  for (const node of await getNodesByIds(nodeIds)) {
    try {
      const { bytes, method } = await exportTrackmanNodeAsset(node, format, scale);
      exports.push({
        nodeId: node.id,
        nodeName: node.name,
        format,
        method,
        base64: figma.base64Encode(bytes),
        width: "width" in node ? node.width : 0,
        height: "height" in node ? node.height : 0,
      });
    } catch (error) {
      console.warn("[trackman] export node asset failed", node.id, error);
    }
  }

  if (exports.length === 0) {
    console.warn("[trackman] export node assets produced no results for", nodeIds.join(", "));
  }

  return { type: request.type, requestId: request.requestId, data: { exports } };
};

export const handleTrackManRequest = async (request: any) => {
  switch (request.type) {
    case "trackman_get_file":
      return await exportFile(request);
    case "trackman_get_nodes":
      return await exportNodes(request);
    case "trackman_export_nodes":
      return await exportNodeAssets(request);
    case "trackman_export_probe":
      return await exportProbe(request);
    case "trackman_get_metadata":
      return {
        type: request.type,
        requestId: request.requestId,
        data: {
          fileName: figma.root.name,
          fileKey: figma.fileKey || "",
          currentPageId: figma.currentPage.id,
          currentPageName: figma.currentPage.name,
          selectionCount: figma.currentPage.selection.length,
        },
      };
    case "trackman_navigate_to_page": {
      const pageName = request.params && request.params.pageName
        ? String(request.params.pageName)
        : "";
      if (!pageName) throw new Error("pageName is required");
      const data = await navigateToPage(pageName);
      return { type: request.type, requestId: request.requestId, data };
    }
    default:
      return null;
  }
};
