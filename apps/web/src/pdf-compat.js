function installUpsert(prototype) {
  if (typeof prototype.getOrInsert !== "function") {
    Object.defineProperty(prototype, "getOrInsert", {
      writable: true,
      configurable: true,
      value: function getOrInsert(key, value) {
        if (this.has(key)) {
          return this.get(key);
        }
        this.set(key, value);
        return value;
      },
    });
  }
  if (typeof prototype.getOrInsertComputed !== "function") {
    Object.defineProperty(prototype, "getOrInsertComputed", {
      writable: true,
      configurable: true,
      value: function getOrInsertComputed(key, callback) {
        if (typeof callback !== "function") {
          throw new TypeError("getOrInsertComputed callback must be a function");
        }
        if (this.has(key)) {
          return this.get(key);
        }
        const value = callback(key);
        this.set(key, value);
        return value;
      },
    });
  }
}

installUpsert(Map.prototype);
installUpsert(WeakMap.prototype);
