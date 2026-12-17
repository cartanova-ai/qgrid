export class SmoothWeightedRoundRobin {
  readonly weights = new Map<number, number>();
  readonly currentScores = new Map<number, number>();

  setToken(tokenId: number, weight: number): void {
    if (!Number.isInteger(weight) || weight < 1 || weight > 100) {
      throw new RangeError("weight must be an integer between 1 and 100");
    }

    if (this.weights.get(tokenId) === weight) return;
    this.weights.set(tokenId, weight);
    this.resetScores();
  }

  removeToken(tokenId: number): void {
    if (!this.weights.delete(tokenId)) return;
    this.currentScores.delete(tokenId);
    this.resetScores();
  }

  resetScores(): void {
    this.currentScores.clear();
  }

  select(eligibleTokenIds: ReadonlySet<number>): number | null {
    let selected: number | null = null;
    let selectedScore = Number.NEGATIVE_INFINITY;
    let totalWeight = 0;

    for (const tokenId of eligibleTokenIds) {
      const weight = this.weights.get(tokenId);

      if (weight === undefined) continue;
      totalWeight += weight;
      const score = (this.currentScores.get(tokenId) ?? 0) + weight;
      this.currentScores.set(tokenId, score);

      if (
        selected === null ||
        score > selectedScore ||
        (score === selectedScore && tokenId < selected)
      ) {
        selected = tokenId;
        selectedScore = score;
      }
    }

    if (selected === null) return null;

    this.currentScores.set(selected, selectedScore - totalWeight);

    return selected;
  }
}
