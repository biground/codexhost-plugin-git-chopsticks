/**
 * Deterministic multi-lane Git commit graph layout engine.
 */

export const GRAPH_PALETTE = [
  "#f59e0b",
  "#38bdf8",
  "#a78bfa",
  "#34d399",
  "#fb7185",
  "#fb923c",
  "#22d3ee",
  "#e879f9",
];

export function computeGraphLayout(commits) {
  const lanes = [];
  let nextColor = 0;

  const allocColor = () => {
    const color = nextColor % GRAPH_PALETTE.length;
    nextColor += 1;
    return color;
  };

  const findFreeLane = (startFrom = 0) => {
    for (let i = startFrom; i < lanes.length; i += 1) {
      if (lanes[i] === null) return i;
    }
    lanes.push(null);
    return lanes.length - 1;
  };

  const trimTrailingNulls = () => {
    while (lanes.length > 0 && lanes[lanes.length - 1] === null) {
      lanes.pop();
    }
  };

  const rows = [];
  let maxLanes = 1;

  for (const commit of commits) {
    const matchingIndices = [];
    for (let i = 0; i < lanes.length; i += 1) {
      if (lanes[i] !== null && lanes[i].hash === commit.hash) {
        matchingIndices.push(i);
      }
    }

    let lane;
    let color;
    const incoming = [];

    if (matchingIndices.length > 0) {
      lane = matchingIndices[0];
      color = lanes[lane].color;
      for (const idx of matchingIndices) {
        incoming.push({ fromLane: idx, toLane: lane, color: lanes[idx].color });
      }
      for (let k = 1; k < matchingIndices.length; k += 1) {
        lanes[matchingIndices[k]] = null;
      }
    } else {
      lane = findFreeLane(0);
      color = allocColor();
      lanes[lane] = { hash: commit.hash, color };
    }

    const passThrough = [];
    for (let i = 0; i < lanes.length; i += 1) {
      if (i !== lane && lanes[i] !== null) {
        passThrough.push({ lane: i, color: lanes[i].color });
      }
    }

    const parents = Array.isArray(commit.parents) ? commit.parents : [];
    const outgoing = [];

    if (parents.length === 0) {
      lanes[lane] = null;
    } else {
      const firstParent = parents[0];
      let firstParentExisting = -1;
      for (let i = 0; i < lanes.length; i += 1) {
        if (i !== lane && lanes[i] !== null && lanes[i].hash === firstParent) {
          firstParentExisting = i;
          break;
        }
      }

      if (firstParentExisting !== -1) {
        outgoing.push({ fromLane: lane, toLane: firstParentExisting, color });
        lanes[lane] = null;
      } else {
        lanes[lane] = { hash: firstParent, color };
        outgoing.push({ fromLane: lane, toLane: lane, color });
      }

      for (let p = 1; p < parents.length; p += 1) {
        const parentHash = parents[p];
        let existingIdx = -1;
        for (let i = 0; i < lanes.length; i += 1) {
          if (lanes[i] !== null && lanes[i].hash === parentHash) {
            existingIdx = i;
            break;
          }
        }
        if (existingIdx !== -1) {
          outgoing.push({ fromLane: lane, toLane: existingIdx, color: lanes[existingIdx].color });
        } else {
          const newLane = findFreeLane(0);
          const branchColor = allocColor();
          lanes[newLane] = { hash: parentHash, color: branchColor };
          outgoing.push({ fromLane: lane, toLane: newLane, color: branchColor });
        }
      }
    }

    let rowLaneCount = Math.max(lane + 1, lanes.length);
    for (let i = 0; i < incoming.length; i += 1) {
      const e = incoming[i];
      const m = (e.fromLane > e.toLane ? e.fromLane : e.toLane) + 1;
      if (m > rowLaneCount) rowLaneCount = m;
    }
    for (let i = 0; i < outgoing.length; i += 1) {
      const e = outgoing[i];
      const m = (e.fromLane > e.toLane ? e.fromLane : e.toLane) + 1;
      if (m > rowLaneCount) rowLaneCount = m;
    }
    for (let i = 0; i < passThrough.length; i += 1) {
      const m = passThrough[i].lane + 1;
      if (m > rowLaneCount) rowLaneCount = m;
    }
    if (rowLaneCount > maxLanes) maxLanes = rowLaneCount;

    rows.push({
      hash: commit.hash,
      lane,
      color,
      isMerge: parents.length > 1,
      isHead: Array.isArray(commit.refs) && commit.refs.some((r) => r.isHead),
      incoming,
      outgoing,
      passThrough,
      laneCount: rowLaneCount,
    });

    trimTrailingNulls();
  }

  return { rows, maxLanes };
}
