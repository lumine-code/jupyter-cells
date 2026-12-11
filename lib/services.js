// The consumed service handles, in one place every module reads. Services
// arrive and leave on their own schedule, so nothing here is cached by the
// consumers — always read through the getter.

const { ServiceSelection } = require("lumine");

const execution = createServiceStack();
const kernel = createServiceStack();
let output = new ServiceSelection();
const adapters = new Set();
let lifecycleGeneration = 0;

function createServiceStack() {
  const edges = [];
  return {
    add(service) {
      const edge = { service };
      edges.push(edge);
      return () => {
        const index = edges.indexOf(edge);
        if (index !== -1) edges.splice(index, 1);
      };
    },
    get() {
      return edges.at(-1)?.service ?? null;
    },
    clear() {
      edges.length = 0;
    },
  };
}

module.exports = {
  getLifecycleGeneration() {
    return lifecycleGeneration;
  },
  invalidate() {
    lifecycleGeneration++;
  },
  addExecution: execution.add,
  getExecution: execution.get,
  addKernel: kernel.add,
  getKernel: kernel.get,
  addOutput(service, delivery) {
    return output.add(service, delivery);
  },
  getOutput() {
    return output.current ?? null;
  },
  addAdapter(service) {
    const edge = { service };
    adapters.add(edge);
    return () => adapters.delete(edge);
  },
  getAdapter(item) {
    for (const { service } of adapters) {
      const adapter = service.getAdapterForItem?.(item);
      if (adapter) return adapter;
    }
    return null;
  },
  clear() {
    execution.clear();
    kernel.clear();
    output.dispose();
    output = new ServiceSelection();
    adapters.clear();
  },
};
