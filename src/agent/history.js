export class ChatHistory {
  constructor(systemPrompt) {
    this.messages = [{ role: "system", content: systemPrompt }];
    this.compactCut = 0;
  }

  updateSystemPrompt(newPrompt) {
    if (this.messages.length && this.messages[0].role === "system") {
      this.messages[0].content = newPrompt;
    } else {
      this.messages.unshift({ role: "system", content: newPrompt });
    }
  }

  addUser(content, images = null) {
    const msg = { role: "user", content };
    if (Array.isArray(images) && images.length) {
      msg.images = images;
    }
    this.messages.push(msg);
  }

  addAssistant(content) {
    this.messages.push({ role: "assistant", content });
  }

  // Kısıtlı kurtarma başarılı olunca bozuk asistan metnini temiz çağrıyla değiştirir.
  replaceLastAssistant(content) {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      if (this.messages[i].role === "assistant") {
        this.messages[i] = { role: "assistant", content };
        return true;
      }
    }
    return false;
  }

  addToolResult(toolName, result) {
    this.messages.push({
      role: "user",
      content: `Tool Result (${toolName}):\n${result}`,
    });
  }

  getMessages() {
    return this.messages;
  }

  clear() {
    const sys = this.messages.find((m) => m.role === "system");
    this.messages = sys ? [sys] : [];
    this.compactCut = 0;
  }
}
