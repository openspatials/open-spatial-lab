// Pure Interface projection and control surface for the live Scene layer stack (`LAYERS-CONTRACT-V0.md` §9.1 Slice M3-3).
// Owns no renderer handles, imports no renderer or importer module, and delegates every mutation to the injected
// Scene Manager layer controller.

const FORMAT_LABELS = Object.freeze({
  "x3d-json": "X3D",
  "x3d-xml": "X3D",
  gltf: "glTF",
  wow: "WoW",
  "meaning-json": "Meaning",
  application: "Application",
});

export function createApplicationLayerPanel({ document, mount = null, readLayerController, onChanged = null } = {}) {
  const host = mount ?? document?.querySelector?.(".header-actions");
  if (!host || !document) return { refresh() {}, dispose() {}, element: null };

  const details = document.createElement("details");
  details.className = "renderer-capabilities scene-layer-panel";
  details.setAttribute("data-testid", "scene-layer-panel");

  const summary = document.createElement("summary");
  summary.id = "scene-layer-summary";
  summary.textContent = "Layers: 0";

  const panel = document.createElement("section");
  panel.setAttribute("aria-label", "Scene layers");
  panel.setAttribute("data-testid", "scene-layer-list");

  details.append(summary, panel);
  host.prepend(details);

  let busy = false;
  const runAction = async (fn) => {
    if (busy) return;
    busy = true;
    try {
      await fn();
    } finally {
      busy = false;
      refresh();
      onChanged?.();
    }
  };

  const refresh = () => {
    const controller = readLayerController?.() ?? null;
    const layers = controller?.layers?.() ?? [];
    if (!layers.length) {
      details.hidden = true;
      summary.textContent = "Layers: 0";
      panel.replaceChildren();
      return;
    }
    details.hidden = false;
    const visibleCount = layers.filter((layer) => layer.visible).length;
    summary.textContent = `Layers: ${visibleCount}/${layers.length} visible`;
    panel.replaceChildren();

    for (const layer of layers) {
      const row = document.createElement("div");
      row.className = "scene-layer-row";
      row.setAttribute("data-testid", "scene-layer-row");
      row.setAttribute("data-layer-name", layer.name);
      row.setAttribute("data-layer-role", layer.role ?? "overlay");
      row.setAttribute("data-layer-visible", String(Boolean(layer.visible)));
      Object.assign(row.style, {
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: "8px",
        padding: "4px 0",
      });

      const format = layer.source?.format ?? "unknown";
      const label = document.createElement("span");
      const strong = document.createElement("strong");
      strong.textContent = layer.name;
      const meta = document.createTextNode(
        ` · ${layer.role ?? "layer"} · ${FORMAT_LABELS[format] ?? format} · ${layer.visible ? "Visible" : "Hidden"}`,
      );
      label.append(strong, meta);

      const controls = document.createElement("span");
      Object.assign(controls.style, { display: "inline-flex", gap: "6px" });

      if (typeof controller.setLayerVisible === "function") {
        const toggleButton = document.createElement("button");
        toggleButton.type = "button";
        toggleButton.setAttribute("data-action", "toggle-visibility");
        toggleButton.setAttribute("data-layer-name", layer.name);
        toggleButton.textContent = layer.visible ? "Hide" : "Show";
        toggleButton.addEventListener("click", () => runAction(() => controller.setLayerVisible(layer.name, !layer.visible)));
        controls.append(toggleButton);
      }

      if (typeof controller.removeLayer === "function" && layer.role !== "world") {
        const removeButton = document.createElement("button");
        removeButton.type = "button";
        removeButton.setAttribute("data-action", "remove-layer");
        removeButton.setAttribute("data-layer-name", layer.name);
        removeButton.textContent = "Remove";
        removeButton.addEventListener("click", () => runAction(() => controller.removeLayer(layer.name)));
        controls.append(removeButton);
      }

      row.append(label, controls);
      panel.append(row);
    }

    const admitted = controller?.admittedSources?.() ?? [];
    if (admitted.length && typeof controller.addAdmittedLayer === "function") {
      const addBar = document.createElement("div");
      addBar.setAttribute("data-testid", "scene-layer-add-bar");
      Object.assign(addBar.style, { display: "flex", gap: "6px", marginTop: "6px", alignItems: "center" });

      const select = document.createElement("select");
      select.setAttribute("data-testid", "scene-layer-source-select");
      select.setAttribute("aria-label", "Admitted overlay source");
      for (const item of admitted) {
        const option = document.createElement("option");
        option.value = item.key;
        option.textContent = item.label ?? item.key;
        select.append(option);
      }

      const addButton = document.createElement("button");
      addButton.type = "button";
      addButton.setAttribute("data-testid", "scene-layer-add-button");
      addButton.setAttribute("data-action", "add-layer");
      addButton.textContent = "Add layer";
      addButton.addEventListener("click", () => runAction(() => controller.addAdmittedLayer(select.value)));

      addBar.append(select, addButton);
      panel.append(addBar);
    }
  };

  details.addEventListener("toggle", refresh);
  refresh();
  return Object.freeze({
    element: details,
    refresh,
    dispose() {
      details.removeEventListener("toggle", refresh);
      details.remove();
    },
  });
}
