export class Heap {
  constructor(before, keyOf) {
    this.before = before;
    this.keyOf = keyOf;
    this.index = keyOf ? new Map() : null;
    this.items = [];
  }

  get first() { return this.items[0]; }

  put(i, item) {
    this.items[i] = item;
    if (this.index) this.index.set(this.keyOf(item), i);
  }

  up(i, item) {
    const { items, before } = this;
    while (i > 0) {
      const parent = (i - 1) >>> 1;
      if (!before(item, items[parent])) break;
      this.put(i, items[parent]);
      i = parent;
    }
    this.put(i, item);
  }

  down(i, item) {
    const { items, before } = this;
    while (i * 2 + 1 < items.length) {
      let child = i * 2 + 1;
      if (child + 1 < items.length && before(items[child + 1], items[child])) child++;
      if (!before(items[child], item)) break;
      this.put(i, items[child]);
      i = child;
    }
    this.put(i, item);
  }

  push(item) {
    if (this.index) this.remove(this.keyOf(item));
    this.up(this.items.length, item);
  }

  remove(key) {
    const i = this.index?.get(key);
    if (i !== undefined) return this.removeAt(i);
  }

  removeAt(i) {
    const { items } = this;
    if (i >= items.length) return;
    const item = items[i], last = items.pop();
    if (this.index) this.index.delete(this.keyOf(item));
    if (i < items.length) {
      if (i > 0 && this.before(last, items[(i - 1) >>> 1])) this.up(i, last);
      else this.down(i, last);
    }
    return item;
  }

  pop() { return this.removeAt(0); }
}
