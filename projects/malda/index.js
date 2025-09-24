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
  // Mainnet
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

// Borrows PER CHAIN using cross-chain events
async function borrowed(api) {
  const chain = api.chain
  
  // Map chain to correct chain ID (mainnet)
  let chainId = CHAIN_IDS[chain]
  
  // For Linea: use contract totalBorrows minus cross-chain borrows (to avoid double counting)
  if (chain === 'linea') {
    const marketAddresses = Object.values(markets) // All markets on Linea
    const [borrowAmounts, underlyingTokens] = await Promise.all([
      api.multiCall({
        abi: 'function totalBorrows() view returns (uint256)',
        calls: marketAddresses
      }),
      api.multiCall({
        abi: 'function underlying() view returns (address)',
        calls: marketAddresses
      })
    ])
    
    // Get all cross-chain borrows to subtract from totalBorrows
    const allCrossChainQuery = `
      query {
        allCrossChainBorrows: merc20HostBorrowOnExtensionChains(
          first: 1000
        ) {
          market
          amount
        }
        allCrossChainRepays: merc20HostRepayExternals(
          first: 1000
        ) {
          market
          amount
        }
      }
    `
    
    try {
      const crossChainResult = await querySubgraph(allCrossChainQuery)
      const allCrossChainBorrows = crossChainResult.allCrossChainBorrows || []
      const allCrossChainRepays = crossChainResult.allCrossChainRepays || []
      
      // Calculate net cross-chain borrows by market
      const crossChainNetByMarket = {}
      
      allCrossChainBorrows.forEach(event => {
        const market = event.market.toLowerCase()
        if (!crossChainNetByMarket[market]) crossChainNetByMarket[market] = 0n
        crossChainNetByMarket[market] += BigInt(event.amount)
      })
      
      allCrossChainRepays.forEach(event => {
        const market = event.market.toLowerCase()
        if (!crossChainNetByMarket[market]) crossChainNetByMarket[market] = 0n
        crossChainNetByMarket[market] -= BigInt(event.amount)
      })
      
      // Add native Linea borrows (totalBorrows - crossChain)
      underlyingTokens.forEach((token, i) => {
        if (borrowAmounts[i] && borrowAmounts[i] !== '0') {
          const marketAddr = marketAddresses[i].toLowerCase()
          const totalBorrows = BigInt(borrowAmounts[i])
          const crossChainNet = crossChainNetByMarket[marketAddr] || 0n
          const nativeLineBorrows = totalBorrows - crossChainNet
          
          if (nativeLineBorrows > 0n) {
            api.add(token, nativeLineBorrows.toString())
          }
        }
      })
      
    } catch (error) {
      console.error('Error fetching cross-chain data for Linea deduction:', error)
      // Fallback: use full totalBorrows if subgraph fails
      underlyingTokens.forEach((token, i) => {
        if (borrowAmounts[i] && borrowAmounts[i] !== '0') {
          api.add(token, borrowAmounts[i])
        }
      })
    }
    
    return api.getBalances()
  }
  
  // For extension chains: use cross-chain events to show borrows on this specific chain
  const query = `
    query {
      crossChainBorrows: merc20HostBorrowOnExtensionChains(
        where: { dstChainId: "${chainId}" }
        first: 1000
      ) {
        market
        amount
        dstChainId
      }
      crossChainRepays: merc20HostRepayExternals(
        where: { chainId: "${chainId}" }
        first: 1000
      ) {
        market
        amount
        chainId
      }
    }
  `
  
  try {
    const result = await querySubgraph(query)
    const crossChainBorrows = result.crossChainBorrows || []
    const crossChainRepays = result.crossChainRepays || []
    
    // Get underlying tokens for markets (multi-chain only for extension chains)
    const marketAddresses = [markets.USDC, markets.WETH, markets.USDT, markets.BTC]
    const underlyingTokens = await api.multiCall({
      abi: 'function underlying() view returns (address)',
      calls: marketAddresses
    })
    
    // Aggregate cross-chain borrows by market
    const borrowsByMarket = {}
    crossChainBorrows.forEach(event => {
      const market = event.market.toLowerCase()
      if (!borrowsByMarket[market]) {
        borrowsByMarket[market] = 0n
      }
      borrowsByMarket[market] += BigInt(event.amount)
    })
    
    // Aggregate cross-chain repays by market
    const repaysByMarket = {}
    crossChainRepays.forEach(event => {
      const market = event.market.toLowerCase()
      if (!repaysByMarket[market]) {
        repaysByMarket[market] = 0n
      }
      repaysByMarket[market] += BigInt(event.amount)
    })
    
    // Calculate net cross-chain borrows for this extension chain
    marketAddresses.forEach((marketAddr, i) => {
      const market = marketAddr.toLowerCase()
      const borrowAmount = borrowsByMarket[market] || 0n
      const repayAmount = repaysByMarket[market] || 0n
      const netBorrow = borrowAmount - repayAmount
      
      if (netBorrow > 0n) {
        api.add(underlyingTokens[i], netBorrow.toString())
      }
    })
    
  } catch (error) {
    console.error(`Error fetching cross-chain borrow data for ${chain}:`, error)
  }
  
  return api.getBalances()
}


module.exports = {
  methodology: `
    Malda Protocol per-chain metrics using UNIFIED approach:
    
    TVL (ALL CHAINS): balanceOf(underlying, market) - consistent method across all chains
    - Ethereum: Gateway contract balances
    - Base: Gateway contract balances  
    - Linea: Lending market contract balances
    
    BORROWED (PER CHAIN): Cross-chain event tracking to show physical location of borrows
    - Linea (host): totalBorrows() MINUS cross-chain borrows = native Linea borrows only
    - Extension chains: Cross-chain events (borrows - repays) on specific chain
      * merc20HostBorrowOnExtensionChains(dstChainId) - borrows TO this chain
      * merc20HostRepayExternals(chainId) - repays FROM this chain
    
    Note: DefiLlama automatically calculates supplied = TVL + Borrowed
    
    Markets: USDC, WETH, USDT, BTC (multi-chain) + WSTETH, EZETH, WEETH, WRSETH (Linea-only)
    Mainnet: Ethereum, Base, Linea chains
  `,
  start: 1735689600, // January 1, 2025 - Update with actual mainnet launch
  
  ethereum: {
    tvl,      // Real liquidity on Ethereum  
    borrowed  // Borrows TO Ethereum (dstChainId = 1)
  },
  base: {
    tvl,      // Real liquidity on Base
    borrowed  // Borrows TO Base (dstChainId = 8453) 
  },
  linea: {
    tvl,      // Real liquidity on Linea
    borrowed  // Native Linea borrows (totalBorrows - cross-chain)
  }
}