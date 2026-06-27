export async function exportNodeBytes(node: any, settings: any): Promise<Uint8Array> {
  if (settings.format === "SVG" || settings.format === "PDF") {
    return await node.exportAsync(settings);
  }

  let parent: PageNode = figma.currentPage;
  let current: BaseNode | null = node;
  while (current && current.type !== "PAGE") {
    current = current.parent;
  }
  if (current && current.type === "PAGE") {
    parent = current;
  }

  const bounds = node.absoluteBoundingBox ?? {
    x: 0,
    y: 0,
    width: node.width ?? 1,
    height: node.height ?? 1,
  };
  const frame = figma.createFrame();
  frame.name = "__figma_mcp_export_temp__";
  frame.resize(Math.max(1, bounds.width), Math.max(1, bounds.height));
  frame.x = bounds.x;
  frame.y = bounds.y;
  frame.fills = [];
  frame.strokes = [];
  frame.clipsContent = false;
  parent.appendChild(frame);

  try {
    const clone = node.clone();
    frame.appendChild(clone);
    clone.x = 0;
    clone.y = 0;
    return await frame.exportAsync(settings);
  } finally {
    if (!frame.removed) {
      frame.remove();
    }
  }
}
