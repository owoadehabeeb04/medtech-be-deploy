const normalize = (name: string): string => String(name || "").trim().toUpperCase().replace(/[^A-Z\s]/g, " ").replace(/\s+/g, " ").trim();

const levenshtein = (a: string, b: string): number => {
	const matrix: number[][] = [];
	for (let i = 0; i <= b.length; i++) matrix[i] = [i];
	for (let j = 0; j <= a.length; j++) matrix[0][j] = j;
	for (let i = 1; i <= b.length; i++) {
		for (let j = 1; j <= a.length; j++) {
			matrix[i][j] = b.charAt(i - 1) === a.charAt(j - 1) ? matrix[i - 1][j - 1] : Math.min(matrix[i - 1][j - 1] + 1, matrix[i][j - 1] + 1, matrix[i - 1][j] + 1);
		}
	}
	return matrix[b.length][a.length];
};

/**
 * Does the name on a bank account belong to this person? Banks put names in any order and add middle names ("DOE JOHN CHUKWU" for
 * "John Doe"), so the check is: every word of the person's name appears in the bank's name (in any order), or the two names are at least
 * 80% alike. A one-word name must match exactly. Nothing matches an empty name.
 */
export const namesMatch = (own: string, bank: string): boolean => {
	const a = normalize(own);
	const b = normalize(bank);
	if (!a || !b) return false;
	if (a === b) return true;
	const ownWords = a.split(" ").filter((word) => word.length > 1);
	const bankWords = new Set(b.split(" "));
	if (ownWords.length >= 2 && ownWords.every((word) => bankWords.has(word))) return true;
	const longer = a.length > b.length ? a : b;
	const shorter = a.length > b.length ? b : a;
	return (longer.length - levenshtein(longer, shorter)) / longer.length >= 0.8;
};
