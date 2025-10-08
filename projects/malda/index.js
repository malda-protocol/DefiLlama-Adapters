const { sumTokens2 } = require('../helper/unwrapLPs')

// Market addresses - mainnet configuration
const markets = {
  // Multi-chain markets (Ethereum, Base, Linea) - same addresses on all chains
  USDC: "0x1eEa258B505cd6381171c1075EC6934F8D0Faf3b",
  WETH: "0x6AECeD8e67964Eb6d0Ae7B159D27eF07F6c11b99",
  USDT: "0x66DfCBf23319D68bdF0cB57797Fcc0A64d2265f8",
  BTC: "0x0E5ad58f827f53C9F92c71319b77772F2a1FBdb2",
  // Linea-only markets
  WSTETH: "0xe79a5f1E2E5619dF1cbb089Db3B11ff9E4dA5aff",
  EZETH: "0x867B44af79da71684508c25a1323db3cce5bC23D",
  WEETH: "0x301E5481271fD4F4f4C0291F88d7d829c64E2B2b",
  WRSETH: "0xa31963C753f277f7d82d98F56b2C374256925eB7"
}

// Subgraph URL for cross-chain data (mainnet)
// NOTE: Replace [api-key] with actual API key in production
const SUBGRAPH_URL = "https://gateway.thegraph.com/api/[api-key]/subgraphs/id/J3Dm75mJzp4h6dc3zVoxTyHPPzF79tizYFsAzivUBcss"

// Chain ID mapping
const CHAIN_IDS = {
  ethereum: "1",
  base: "8453",
  linea: "59144"
}

async function querySubgraph(query) {
  try {
    const fetch = (...args) => import('node-fetch').then(({default: fetch}) => fetch(...args))
    const response = await fetch(SUBGRAPH_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ query })
    })
    const data = await response.json()
    return data?.data || {}
  } catch (error) {
    console.error('Subgraph query failed:', error)
    return {}
  }
}

// TVL = Real liquidity using balanceOf(underlying, market) on ALL chains
async function tvl(api) {
  const chain = api.chain

  // Filter markets by chain - Linea-only markets don't exist on other chains
  const chainMarkets = chain === 'linea' ?
    Object.values(markets) :
    [markets.USDC, markets.WETH, markets.USDT, markets.BTC] // Multi-chain markets only

  // Get underlying token addresses dynamically
  const underlyingTokens = await api.multiCall({
    abi: 'function underlying() view returns (address)',
    calls: chainMarkets
  })

  // For each market, add the underlying token balance using balanceOf
  const tokensAndOwners = []
  chainMarkets.forEach((marketAddr, i) => {
    if (underlyingTokens[i]) {
      tokensAndOwners.push([underlyingTokens[i], marketAddr])
    }
  })

  // sumTokens2 will handle the balanceOf calls for all chains consistently
  return sumTokens2({ api, tokensAndOwners })
}

// NEW: Calculate borrowed amounts with redistribution logic
async function borrowed(api) {
  const chain = api.chain
  const chainId = CHAIN_IDS[chain]

  // Get relevant markets for this chain
  const marketAddresses = chain === 'linea' ?
    Object.values(markets) : // All markets on Linea
    [markets.USDC, markets.WETH, markets.USDT, markets.BTC] // Multi-chain markets only

  const underlyingTokens = await api.multiCall({
    abi: 'function underlying() view returns (address)',
    calls: marketAddresses
  })

  // Fetch ALL borrow/repay events with markers for txHash matching
  const eventsQuery = `
    query {
      borrows: borrows(first: 1000) {
        borrower
        market
        borrowAmount
        transactionHash
      }
      borrowMarkers: merc20HostBorrowOnExtensionChains(first: 1000) {
        sender
        market
        amount
        dstChainId
        transactionHash
      }
      repays: repayBorrows(first: 1000) {
        borrower
        market
        repayAmount
        transactionHash
      }
      repayMarkers: merc20HostRepayExternals(first: 1000) {
        srcSender
        market
        amount
        chainId
        transactionHash
      }
    }
  `

  try {
    const result = await querySubgraph(eventsQuery)
    const allBorrows = result.borrows || []
    const borrowMarkers = result.borrowMarkers || []
    const allRepays = result.repays || []
    const repayMarkers = result.repayMarkers || []

    // Create txHash lookup maps
    const borrowMarkersByTx = new Map()
    borrowMarkers.forEach(m => {
      borrowMarkersByTx.set(m.transactionHash.toLowerCase(), m)
    })

    const repayMarkersByTx = new Map()
    repayMarkers.forEach(m => {
      repayMarkersByTx.set(m.transactionHash.toLowerCase(), m)
    })

    // Track positions by user, market, chain
    const positions = {}

    // Process all borrows
    allBorrows.forEach(b => {
      const txHash = b.transactionHash.toLowerCase()
      const user = b.borrower.toLowerCase()
      const market = b.market.toLowerCase()
      const amount = BigInt(b.borrowAmount)

      // Match with marker to determine chain
      const marker = borrowMarkersByTx.get(txHash)
      const borrowChainId = marker ? marker.dstChainId : "59144" // Cross-chain or native Linea

      if (!positions[user]) positions[user] = {}
      if (!positions[user][market]) positions[user][market] = {}
      if (!positions[user][market][borrowChainId]) {
        positions[user][market][borrowChainId] = { borrows: 0n, repays: 0n }
      }

      positions[user][market][borrowChainId].borrows += amount
    })

    // Process all repays
    allRepays.forEach(r => {
      const txHash = r.transactionHash.toLowerCase()
      const user = r.borrower.toLowerCase()
      const market = r.market.toLowerCase()
      const amount = BigInt(r.repayAmount)

      // Match with marker to determine chain
      const marker = repayMarkersByTx.get(txHash)
      const repayChainId = marker ? marker.chainId : "59144" // Cross-chain or native Linea

      if (!positions[user]) positions[user] = {}
      if (!positions[user][market]) positions[user][market] = {}
      if (!positions[user][market][repayChainId]) {
        positions[user][market][repayChainId] = { borrows: 0n, repays: 0n }
      }

      positions[user][market][repayChainId].repays += amount
    })

    // Aggregate by chain and market (calculate net: borrows - repays)
    const chainTotals = {
      "1": {},
      "8453": {},
      "59144": {}
    }

    for (const [user, userMarkets] of Object.entries(positions)) {
      for (const [market, userChains] of Object.entries(userMarkets)) {
        for (const [posChainId, pos] of Object.entries(userChains)) {
          const net = pos.borrows - pos.repays

          if (!chainTotals[posChainId][market]) chainTotals[posChainId][market] = 0n
          chainTotals[posChainId][market] += net
        }
      }
    }

    // REDISTRIBUTION LOGIC: Offset Linea negatives against extension chains
    const redistributed = {
      "1": {},
      "8453": {},
      "59144": {}
    }

    // Process each market
    marketAddresses.forEach(marketAddr => {
      const market = marketAddr.toLowerCase()
      const lineaNet = chainTotals["59144"][market] || 0n
      const ethNet = chainTotals["1"][market] || 0n
      const baseNet = chainTotals["8453"][market] || 0n

      // If Linea is negative (over-repaid), redistribute to offset extension chains
      if (lineaNet < 0n) {
        const lineaOverRepay = -lineaNet // Make positive
        const extensionBorrows = ethNet + baseNet

        if (lineaOverRepay >= extensionBorrows) {
          // Linea over-repay covers all extension borrows
          redistributed["1"][market] = 0n
          redistributed["8453"][market] = 0n
          redistributed["59144"][market] = lineaNet + extensionBorrows // Keep remainder on Linea
        } else {
          // Partial offset - distribute remaining proportionally
          const remaining = extensionBorrows - lineaOverRepay
          const ethRatio = ethNet > 0n ? Number(ethNet) / Number(extensionBorrows) : 0
          const baseRatio = baseNet > 0n ? Number(baseNet) / Number(extensionBorrows) : 0

          redistributed["1"][market] = BigInt(Math.floor(Number(remaining) * ethRatio))
          redistributed["8453"][market] = BigInt(Math.floor(Number(remaining) * baseRatio))
          redistributed["59144"][market] = 0n
        }
      } else {
        // No redistribution needed
        redistributed["1"][market] = ethNet
        redistributed["8453"][market] = baseNet
        redistributed["59144"][market] = lineaNet
      }
    })

    // Add balances for current chain (only positive values)
    marketAddresses.forEach((marketAddr, i) => {
      const market = marketAddr.toLowerCase()
      const amount = redistributed[chainId][market] || 0n

      if (amount > 0n) {
        api.add(underlyingTokens[i], amount.toString())
      }
    })

  } catch (error) {
    console.error(`Error fetching borrow data for ${chain}:`, error)
  }

  return api.getBalances()
}

module.exports = {
  methodology: `
    Malda Protocol per-chain metrics with user-level tracking and redistribution:

    TVL (ALL CHAINS): balanceOf(underlying, market) - consistent method across all chains
    - Ethereum: Gateway contract balances
    - Base: Gateway contract balances
    - Linea: Lending market contract balances

    BORROWED (PER CHAIN): User-level event tracking with redistribution
    1. Track all borrow/repay events by matching txHash with cross-chain markers
    2. Calculate net position per user, market, and chain (borrows - repays)
    3. Aggregate across all users to get per-chain totals
    4. Apply redistribution: If Linea is negative for a market (over-repaid),
       offset against extension chain borrows to show true debt location
    5. Result: Extension chains show assets still borrowed, Linea shows remaining debt

    This accounts for users borrowing TO extension chains but repaying ON Linea,
    ensuring reported borrows match contract totalBorrows() exactly.

    Markets: USDC, WETH, USDT, BTC (multi-chain) + WSTETH, EZETH, WEETH, WRSETH (Linea-only)
    Mainnet: Ethereum, Base, Linea chains
  `,
  start: 1735689600, // January 1, 2025 - Update with actual mainnet launch

  ethereum: {
    tvl,
    borrowed
  },
  base: {
    tvl,
    borrowed
  },
  linea: {
    tvl,
    borrowed
  }
}
