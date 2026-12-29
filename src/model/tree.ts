import type { ElementDiff, ElementNode, ElementSummary, Rect, Role } from "./types.js";

export interface TreeFilterOptions {
  maxDepth: number;
  maxElements: number;
  roles?: Role[];
  visibleOnly: boolean;
}

export interface PrunedTree {
  elements: ElementNode[];
  totalVisited: number;
  returnedCount: number;
  truncated: boolean;
  continueHint?: string;
}

export function summarizeElement(node: ElementNode): ElementSummary {
  const summary: ElementSummary = {
    elementId: node.elementId,
    name: node.name,
    role: node.role,
    states: [...node.states],
    supportedActions: [...node.supportedActions],
  };
  if (node.value !== undefined) summary.value = node.value;
  if (node.bounds !== undefined) summary.bounds = { ...node.bounds };
  return summary;
}

export function pruneTree(roots: ElementNode[], options: TreeFilterOptions): PrunedTree {
  const roleSet = options.roles && options.roles.length > 0 ? new Set(options.roles) : null;
  let totalVisited = 0;
  let returnedCount = 0;
  let truncated = false;
  const omittedBranchIds: string[] = [];

  function walk(nodes: ElementNode[], depth: number): ElementNode[] {
    const out: ElementNode[] = [];
    for (const node of nodes) {
      totalVisited += 1;
      if (returnedCount >= options.maxElements) {
        truncated = true;
        if (omittedBranchIds.length < 3) omittedBranchIds.push(node.elementId);
        break;
      }

      const isOffscreen = node.states.includes("offscreen");
      if (options.visibleOnly && isOffscreen) {
        continue;
      }

      const matchesRole = roleSet === null || roleSet.has(node.role);
      const hasChildren = Boolean(node.children && node.children.length > 0);
      let prunedChildren: ElementNode[] | undefined;

      if (hasChildren && node.children) {
        if (depth < options.maxDepth) {
          prunedChildren = walk(node.children, depth + 1);
        } else {
          truncated = true;
          if (omittedBranchIds.length < 3) omittedBranchIds.push(node.elementId);
        }
      }

      if (matchesRole) {
        if (returnedCount >= options.maxElements) {
          truncated = true;
          if (omittedBranchIds.length < 3) omittedBranchIds.push(node.elementId);
          break;
        }
        returnedCount += 1;
        const copy: ElementNode = {
          elementId: node.elementId,
          name: node.name,
          role: node.role,
          states: [...node.states],
          supportedActions: [...node.supportedActions],
        };
        if (node.nativeRole !== undefined) copy.nativeRole = node.nativeRole;
        if (node.value !== undefined) copy.value = node.value;
        if (node.bounds !== undefined) copy.bounds = { ...node.bounds };
        if (prunedChildren && prunedChildren.length > 0) copy.children = prunedChildren;
        out.push(copy);
      } else if (prunedChildren && prunedChildren.length > 0) {
        out.push(...prunedChildren);
      }
    }
    return out;
  }

  const elements = walk(roots, 1);
  const result: PrunedTree = {
    elements,
    totalVisited,
    returnedCount,
    truncated,
  };
  if (truncated) {
    const branchHint =
      omittedBranchIds.length > 0
        ? ` Inspect omitted subtrees via rootElementId (e.g. "${omittedBranchIds[0]}"),`
        : "";
    result.continueHint = `Tree was truncated at maxElements=${options.maxElements} or maxDepth=${options.maxDepth}.${branchHint} increase maxElements/maxDepth, filter by roles, or use find_elements.`;
  }
  return result;
}

export function isSparseAccessibilityTree(elements: ElementNode[]): {
  sparse: boolean;
  reason?: string;
} {
  let interactiveCount = 0;
  let namedCount = 0;

  function inspect(nodes: ElementNode[]): void {
    for (const n of nodes) {
      if (n.supportedActions.length > 0 && n.role !== "window") {
        interactiveCount += 1;
      }
      if (n.name.trim().length > 0 && n.role !== "window") {
        namedCount += 1;
      }
      if (n.children) inspect(n.children);
    }
  }

  inspect(elements);

  if (elements.length === 0) {
    return {
      sparse: true,
      reason:
        "No accessibility elements were returned for this window. Use screenshot + pointer as vision fallback.",
    };
  }
  if (interactiveCount === 0 && namedCount <= 1) {
    return {
      sparse: true,
      reason:
        "Window exposed almost no named or interactive accessibility elements (common for canvas/game/custom-drawn UIs). Use screenshot + pointer as vision fallback.",
    };
  }
  return { sparse: false };
}

function boundsEqual(a: Rect | undefined, b: Rect | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}

/**
 * Structural equality that ignores object key order, so values that describe the
 * same thing but were serialized with different key orders compare as equal.
 */
export function deepEqualUnordered(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, i) => deepEqualUnordered(item, b[i]));
  }
  const aKeys = Object.keys(a).filter((k) => (a as Record<string, unknown>)[k] !== undefined);
  const bKeys = Object.keys(b).filter((k) => (b as Record<string, unknown>)[k] !== undefined);
  if (aKeys.length !== bKeys.length) return false;
  return aKeys.every(
    (k) =>
      Object.hasOwn(b, k) &&
      deepEqualUnordered((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]),
  );
}

export function diffElement(
  before: ElementSummary | null,
  after: ElementSummary | null,
): ElementDiff {
  const changes: ElementDiff["changes"] = [];
  if (!before && !after) {
    return { changed: false, changes };
  }
  if (!before && after) {
    changes.push({ field: "existed", before: false, after: true });
    return { changed: true, changes };
  }
  if (before && !after) {
    changes.push({ field: "existed", before: true, after: false });
    return { changed: true, changes };
  }
  if (before && after) {
    if (before.name !== after.name) {
      changes.push({ field: "name", before: before.name, after: after.name });
    }
    if (before.value !== after.value) {
      changes.push({ field: "value", before: before.value, after: after.value });
    }
    const beforeStates = [...before.states].sort().join(",");
    const afterStates = [...after.states].sort().join(",");
    if (beforeStates !== afterStates) {
      changes.push({ field: "states", before: before.states, after: after.states });
    }
    if (!boundsEqual(before.bounds, after.bounds)) {
      changes.push({ field: "bounds", before: before.bounds, after: after.bounds });
    }
  }
  return { changed: changes.length > 0, changes };
}
