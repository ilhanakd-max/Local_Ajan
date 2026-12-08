import { registry } from "../tools/index.js";
import { resolveToolName, repairArgs, validateToolArgs } from "./repair.js";

// Bozuk araç çağrısı kurtarma: Ollama'nın `format` (JSON şeması) özelliğiyle model, geçerli bir
// {"name": <gerçek araç>, "arguments": {...}} üretmeye ZORLANIR (dilbilgisi kısıtlı çözümleme).
// Böylece 0.6B modelin en sık hatası olan kırık JSON / uydurma araç adı yapısal olarak imkânsızlaşır.

const TYPE_MAP = { string: "string", integer: "integer", number: "number", boolean: "boolean", array: "array", object: "object" };

export function buildToolCallSchema(toolNames) {
  const variants = [];
  for (const name of toolNames) {
    const tool = registry.get(name);
    if (!tool) continue;
    const props = {};
    for (const [k, v] of Object.entries(tool.parameters?.properties || {})) {
      props[k] = { type: TYPE_MAP[v.type] || "string" };
    }
    variants.push({
      type: "object",
      properties: {
        name: { type: "string", enum: [name] },
        arguments: {
          type: "object",
          properties: props,
          required: [...(tool.parameters?.required || [])],
        },
      },
      required: ["name", "arguments"],
    });
  }
  if (!variants.length) return null;
  return variants.length === 1 ? variants[0] : { anyOf: variants };
}

// Kısıtlı çıktıyı doğrulanmış çağrıya çevirir; geçersizse null.
export function parseConstrainedOutput(text, toolNames) {
  let obj;
  try {
    obj = JSON.parse(String(text || "").trim());
  } catch {
    return null;
  }
  const name = resolveToolName(obj?.name, toolNames);
  if (!name) return null;
  const tool = registry.get(name);
  const args = repairArgs(obj.arguments, { parameters: tool.parameters });
  if (validateToolArgs(tool, args)) return null;
  return { name, args };
}

export function toolCallText(call) {
  return `<tool_call>\n${JSON.stringify({ name: call.name, arguments: call.args })}\n</tool_call>`;
}
