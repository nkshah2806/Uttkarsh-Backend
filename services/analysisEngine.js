const VisitParameterResult = require("../models/VisitParameterResult");
const Parameter = require("../models/Parameter");
const ParameterMasterContent = require("../models/ParameterMasterContent");
const VisitSelectedContent = require("../models/VisitSelectedContent");

/**
 * Analyzes visit results, computes candidate content items from both
 * the new AST parsed nodes and legacy Master Content, and merges consultant overrides.
 */
exports.generateAutoAnalysis = async (visitId) => {
  // 1. Fetch all parameter results for this visit
  const results = await VisitParameterResult.find({ visit_id: visitId }).populate(
    "parameter_id"
  );

  const abnormalResults = results.filter(
    (r) => r.result_type === "LOW" || r.result_type === "HIGH"
  );

  const abnormalParamIds = abnormalResults.map((r) => r.parameter_id._id);

  // 2. Fetch legacy candidate contents for fallback compatibility
  const candidateContents = await ParameterMasterContent.find({
    parameter_id: { $in: abnormalParamIds },
    is_active: true,
  }).sort({ priority: 1, createdAt: 1 });

  // 3. Fetch existing consultant selection overrides for this visit
  const existingSelections = await VisitSelectedContent.find({ visit_id: visitId });
  const selectionMap = new Map();
  existingSelections.forEach((s) => {
    if (s.node_id && s.parameter_id) {
      selectionMap.set(`${s.parameter_id.toString()}_${s.node_id}`, s.is_selected);
    } else if (s.node_id) {
      selectionMap.set(s.node_id, s.is_selected);
    }

    if (s.parameter_master_content_id) {
      selectionMap.set(s.parameter_master_content_id.toString(), s.is_selected);
      if (s.parameter_id) {
        selectionMap.set(`${s.parameter_id.toString()}_${s.parameter_master_content_id.toString()}`, s.is_selected);
      }
    }
  });

  const analyzedItems = [];

  for (const resItem of abnormalResults) {
    const param = resItem.parameter_id;
    if (!param) continue;

    const paramIdStr = param._id.toString();

    // Use rich hierarchical nodes when the parameter has any authored variant.
    const enNodes = param.parsed_nodes_en || [];
    const hiNodes = param.parsed_nodes_hi || [];
    const guNodes = param.parsed_nodes_gu || [];

    let structuredSections = [];

    if (enNodes.length > 0 || hiNodes.length > 0 || guNodes.length > 0) {
      // Map each localized variant by id / orderIndex for node-level lookup.
      const buildNodeMap = (nodes) => {
        const map = new Map();
        nodes.forEach((n) => {
          map.set(n.id, n);
          map.set(String(n.orderIndex), n);
        });
        return map;
      };
      const hiMap = buildNodeMap(hiNodes);
      const guMap = buildNodeMap(guNodes);

      // A localized node counts as a real translation only when it exists and
      // differs from the English source. Falling back to the English string
      // here would make the PDF report show English for Hindi/Gujarati even
      // though a machine-translatable source exists.
      const localizedContent = (source, ...candidates) => {
        for (const node of candidates) {
          if (node && typeof node.content === "string") {
            const value = node.content.trim();
            if (value && value !== (source || "").trim()) return value;
          }
        }
        return "";
      };

      // Group into sections
      let currentSection = null;

      const normalizeParhejTitle = (rawTitle, categoryType, lang = "en") => {
        const trimmed = String(rawTitle || "").trim();
        if (categoryType !== "PARHEJ") return trimmed;
        if (/अपथ्य|અપથ્ય/.test(trimmed)) return trimmed;
        const numPrefixMatch = trimmed.match(/^(\d+[\.\:\)]\s*)/);
        const prefix = numPrefixMatch ? numPrefixMatch[1] : "";
        const stripped = trimmed.replace(/^(\d+[\.\:\)]\s*)/, "").trim();
        if (/^(parhej|apathya|avoid|don'?ts?|what\s+to\s+avoid|परहेज|क्या\s+न\s+खाएं)$/i.test(stripped)) {
          return lang === "gu" ? `${prefix}અપથ્ય` : `${prefix}अपथ्य`;
        }
        return trimmed;
      };

      enNodes.forEach((node) => {
        const hiText = localizedContent(
          node.content,
          hiMap.get(node.id),
          hiMap.get(String(node.orderIndex))
        );
        const guText = localizedContent(
          node.content,
          guMap.get(node.id),
          guMap.get(String(node.orderIndex))
        );

        if (node.level === 0 || node.nodeType === "section") {
          const catType = node.categoryType || "REPORT";
          currentSection = {
            id: node.id,
            unique_key: `${paramIdStr}_${node.id}`,
            parameter_id: paramIdStr,
            nodeType: "section",
            title_en: normalizeParhejTitle(node.content, catType, "en"),
            title_hi: normalizeParhejTitle(hiText, catType, "hi"),
            title_gu: normalizeParhejTitle(guText, catType, "gu"),
            categoryType: catType,
            orderIndex: node.orderIndex,
            items: [],
          };
          structuredSections.push(currentSection);
        } else {
          if (!currentSection) {
            currentSection = {
              id: `sec_default_${paramIdStr}`,
              unique_key: `${paramIdStr}_sec_default_${paramIdStr}`,
              parameter_id: paramIdStr,
              nodeType: "section",
              title_en: "Overview",
              title_hi: "अवलोकन",
              title_gu: "ઝલક",
              categoryType: "REPORT",
              orderIndex: 0,
              items: [],
            };
            structuredSections.push(currentSection);
          }

          const lookupKey1 = `${paramIdStr}_${node.id}`;
          let isSelected = node.defaultSelected !== false;
          if (selectionMap.has(lookupKey1)) {
            isSelected = selectionMap.get(lookupKey1);
          }

          currentSection.items.push({
            id: node.id,
            unique_key: `${paramIdStr}_${node.id}`,
            parameter_id: paramIdStr,
            parentId: currentSection.id,
            nodeType: node.nodeType,
            text_en: node.content,
            text_hi: hiText,
            text_gu: guText,
            level: node.level || 1,
            isSelectable: node.isSelectable !== false,
            categoryType: node.categoryType || currentSection.categoryType,
            orderIndex: node.orderIndex,
            is_selected: isSelected,
          });
        }
      });
    } else {
      // Legacy Fallback mapping
      const matchingCandidates = candidateContents.filter(
        (c) =>
          c.parameter_id.toString() === paramIdStr &&
          c.result_type === resItem.result_type
      );

      const contentTypes = [
        "REPORT",
        "PROBLEM",
        "CAUSE",
        "PRECAUTION",
        "PATHYA",
        "PARHEJ",
        "MEDICINE",
        "DIET",
      ];

      const LEGACY_SECTION_TITLES = {
        REPORT: { en: "Overview", hi: "अवलोकन", gu: "ઝલક" },
        PROBLEM: { en: "Key Findings & Symptoms", hi: "लक्षण एवं मुख्य निष्कर्ष", gu: "લક્ષણો અને મુખ્ય તારણો" },
        CAUSE: { en: "Possible Factors / Causes", hi: "संभावित कारण", gu: "સંભવિત કારણો" },
        PRECAUTION: { en: "Precautions", hi: "सावधानियाँ", gu: "સાવચેતીઓ" },
        PATHYA: { en: "Pathya (Do's)", hi: "पथ्य (क्या खाएं)", gu: "પથ્ય (શું ખાવું)" },
        PARHEJ: { en: "अपथ्य (Apathya)", hi: "अपथ्य", gu: "અપથ્ય" },
        MEDICINE: { en: "Ayurvedic Solutions", hi: "आयुर्वेदिक समाधान", gu: "આયુર્વેદિક ઉપાયો" },
        DIET: { en: "Diet & Lifestyle", hi: "आहार एवं जीवनशैली", gu: "આહાર અને જીવનशैली".replace("शैली", "શૈલી") },
      };

      contentTypes.forEach((cType, secIdx) => {
        const typeCandidates = matchingCandidates.filter((c) => c.content_type === cType);
        if (typeCandidates.length === 0) return;

        const secId = `sec_legacy_${cType.toLowerCase()}_${paramIdStr}`;
        const titles = LEGACY_SECTION_TITLES[cType] || { en: cType, hi: "", gu: "" };
        const secItems = typeCandidates.map((c, index) => {
          const cIdStr = c._id.toString();
          const lookupKey = `${paramIdStr}_${cIdStr}`;
          let isSelected = index < 2; // Auto-select top 2 by default
          if (selectionMap.has(lookupKey)) {
            isSelected = selectionMap.get(lookupKey);
          } else if (selectionMap.has(cIdStr)) {
            isSelected = selectionMap.get(cIdStr);
          }

          return {
            id: cIdStr,
            unique_key: `${paramIdStr}_${cIdStr}`,
            parameter_id: paramIdStr,
            parentId: secId,
            nodeType: "bullet",
            text_en: c.text_en,
            // Only emit a localized variant when it genuinely differs from the
            // English source; otherwise leave blank so the PDF service can
            // machine-translate it (legacy rows are often backfilled with English).
            text_hi:
              c.text_hi && c.text_hi.trim() && c.text_hi.trim() !== (c.text_en || "").trim()
                ? c.text_hi
                : "",
            text_gu:
              c.text_gu && c.text_gu.trim() && c.text_gu.trim() !== (c.text_en || "").trim()
                ? c.text_gu
                : "",
            priority: c.priority,
            level: 1,
            isSelectable: true,
            categoryType: c.content_type,
            orderIndex: index + 1,
            is_selected: isSelected,
          };
        });

        structuredSections.push({
          id: secId,
          unique_key: `${paramIdStr}_${secId}`,
          parameter_id: paramIdStr,
          nodeType: "section",
          title_en: titles.en,
          title_hi: titles.hi,
          title_gu: titles.gu,
          categoryType: cType,
          orderIndex: secIdx + 1,
          items: secItems,
        });
      });
    }

    analyzedItems.push({
      parameter: {
        id: param._id,
        code: param.code,
        name_en: param.name_en,
        name_hi: param.name_hi,
        name_gu: param.name_gu,
        unit: param.unit,
        normal_min: param.normal_min,
        normal_max: param.normal_max,
        category: param.category,
        version: param.version || 1,
      },
      raw_value: resItem.raw_value,
      result_type: resItem.result_type,
      sections: structuredSections,
      // Retain legacy categorizedContent for older components if needed
      content: mapSectionsToLegacyContent(structuredSections),
    });
  }

  return {
    visit_id: visitId,
    total_parameters: results.length,
    normal_count: results.length - abnormalResults.length,
    abnormal_count: abnormalResults.length,
    analyzed_items: analyzedItems,
  };
};

function mapSectionsToLegacyContent(sections) {
  const map = {
    REPORT: [],
    PROBLEM: [],
    CAUSE: [],
    PRECAUTION: [],
    PATHYA: [],
    PARHEJ: [],
    MEDICINE: [],
    DIET: [],
  };

  sections.forEach((sec) => {
    const cat = sec.categoryType || "REPORT";
    if (!map[cat]) map[cat] = [];
    sec.items.forEach((item) => {
      map[cat].push({
        id: item.id,
        text_en: item.text_en,
        text_hi: item.text_hi,
        text_gu: item.text_gu,
        priority: item.priority || 1,
        content_type: cat,
        is_selected: item.is_selected,
      });
    });
  });

  return map;
}
