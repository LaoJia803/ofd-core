// ==================== 撤销 / 重做历史栈 ====================
// 采用轻量快照机制：仅记录脏文件表、删除表与页面清单副本，
// 保证任意多步编辑与页面增删调序后撤销/重做 100% 状态一致、不漂移。

export class HistoryManager {
  constructor(limit = 50) {
    this.limit = limit;
    this.stack = [];
    this.cursor = -1;
  }

  // 压入新状态快照（若当前不在栈顶则截断重做分支）
  push(snapshot) {
    if (this.cursor < this.stack.length - 1) {
      this.stack.length = this.cursor + 1;
    }
    this.stack.push(snapshot);
    if (this.stack.length > this.limit) {
      this.stack.shift();
    }
    this.cursor = this.stack.length - 1;
  }

  canUndo() {
    return this.cursor > 0;
  }

  canRedo() {
    return this.cursor >= 0 && this.cursor < this.stack.length - 1;
  }

  undo() {
    if (!this.canUndo()) return null;
    this.cursor--;
    return this.stack[this.cursor];
  }

  redo() {
    if (!this.canRedo()) return null;
    this.cursor++;
    return this.stack[this.cursor];
  }

  clear() {
    this.stack.length = 0;
    this.cursor = -1;
  }
}
