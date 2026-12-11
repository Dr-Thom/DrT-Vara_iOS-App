let generation = 0;
let transitioning = false;
let queue = Promise.resolve();

export function sessionGeneration() {
  return generation;
}

export function beginSessionChange() {
  generation += 1;
  transitioning = true;
  return generation;
}

export function finishSessionChange(epoch) {
  if (epoch !== generation) return false;
  transitioning = false;
  return true;
}

export function isCurrentSession(epoch) {
  return epoch === generation;
}

export function isSessionChanging() {
  return transitioning;
}

export function assertCurrentSession(
  epoch, allowTransition = false
) {
  if (
    epoch !== generation ||
    (transitioning && !allowTransition)
  ) {
    throw new Error('Authentication session changed');
  }
}

export function runSessionStorage(
  epoch, operation, allowTransition = false
) {
  const work = queue.then(async () => {
    assertCurrentSession(epoch, allowTransition);
    const result = await operation();
    assertCurrentSession(epoch, allowTransition);
    return result;
  });

  queue = work.catch(() => {});
  return work;
}
