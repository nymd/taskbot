// implemented in task 6
export function startConversationTitles(): () => void { return () => {}; }
export function kickConversationTitles(): void {}
export function sweepConversationTitles(at?: number): Promise<void> { return Promise.resolve(); }
export function setTitleGenerator(fn: ((input: string) => Promise<string>) | null): void {}
