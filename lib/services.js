// The consumed service handles, in one place every module reads. Services
// arrive and leave on their own schedule, so nothing here is cached by the
// consumers — always read through the getter.

const { ServiceSelection } = require("lumine");

let execution = new ServiceSelection();
let kernel = new ServiceSelection();
let output = new ServiceSelection();
const adapters = new Set();
let lifecycleGeneration = 0;

module.exports = {
  getLifecycleGeneration() {
    return lifecycleGeneration;
  },
  invalidate() {
    lifecycleGeneration++;
  },
  addExecution(service, delivery) {
    return execution.add(service, delivery);
  },
  getExecution() {
    return execution.current ?? null;
  },
  addKernel(service, delivery) {
    return kernel.add(service, delivery);
  },
  getKernel() {
    return kernel.current ?? null;
  },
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
    execution.dispose();
    execution = new ServiceSelection();
    kernel.dispose();
    kernel = new ServiceSelection();
    output.dispose();
    output = new ServiceSelection();
    adapters.clear();
  },
};
