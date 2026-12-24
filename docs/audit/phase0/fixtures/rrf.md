# Reciprocal Rank Fusion
Reciprocal rank fusion combines ranked lists from BM25 keyword search and dense vector search. Each document gets 1/(k + rank) from every list, with k = 60.
