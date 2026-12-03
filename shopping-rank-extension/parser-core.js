(function exposeRankParser(root) {
  function toDetailMap(rawValue) {
    try {
      const parsed = typeof rawValue === "string" ? JSON.parse(rawValue || "[]") : rawValue;
      return (Array.isArray(parsed) ? parsed : []).reduce((result, item) => {
        if (item && item.key) result[item.key] = item.value;
        return result;
      }, {});
    } catch (_) {
      return {};
    }
  }

  function isAdRecord(record) {
    let hostname = "";
    try { hostname = new URL(record.href || "", "https://search.shopping.naver.com").hostname; } catch (_) {}
    return record.group === "ad" || record.type === "SA_prod" || /(^|\.)ader\.naver\.com$/i.test(hostname);
  }

  // 1페이지는 네이버가 주는 원본 organicExposeOrder 값을 그대로 썼는데, 이 값이 우리가
  // 광고로 분류해 뺀 자리를 다시 안 채워줘서 "1위, 5위가 통째로 빠지고 2,3,4,6..." 식으로
  // 결번이 생겼다(2026-08-07, "아이소핑크" 수집 리포트에서 실측 확인 — 옛날 DOM 방식 수집
  // 데이터엔 이 문제가 없었는데 fast 방식에서만 재현됨, 네이버 원본 페이지가 fast 파싱에서
  // 더 많은 후보를 보다 보니 우리 광고 판별에 걸리는 항목이 더 있었던 것으로 추정). 페이지
  // 구분 없이 항상 우리가 직접 센 순번(localOrganicOrder)만 쓰도록 통일해서, 원본 필드의
  // 결번 여부와 무관하게 항상 1부터 연속된 순위가 나오게 한다.
  function resolveOrganicRank(rawOrder, pageIndex, localOrganicOrder) {
    const page = Math.max(1, Number(pageIndex) || 1);
    return (page - 1) * 40 + Math.max(1, Number(localOrganicOrder) || 1);
  }

  function isMainListSlot(record) {
    const inventory = String(record?.inventory || "");
    const area = String(record?.area || "");
    const group = String(record?.group || "");
    if (!/^lst\*[NA]$/i.test(inventory)) return false;
    if (!/^lst\*[NA]\.img$/i.test(area)) return false;
    return group === "prod" || group === "ad";
  }

  function firstValue(record, aliases) {
    if (!record || typeof record !== "object") return "";
    for (const key of aliases) {
      const value = record[key];
      if (value !== undefined && value !== null && value !== "") return value;
    }
    return "";
  }

  function unwrapProductRecord(record) {
    if (!record || typeof record !== "object" || Array.isArray(record)) return record;
    const item = record.item;
    if (!item || typeof item !== "object" || Array.isArray(item)) return record;
    return { ...record, ...item };
  }

  function asStringList(value) {
    if (value === undefined || value === null || value === "") return [];
    if (Array.isArray(value)) {
      return [...new Set(value.flatMap(asStringList).map((item) => item.trim()).filter(Boolean))];
    }
    if (typeof value === "object") {
      return [...new Set(Object.values(value).flatMap(asStringList).map((item) => item.trim()).filter(Boolean))];
    }
    return [...new Set(String(value).split(/[,|>]/).map((item) => item.trim()).filter(Boolean))];
  }

  function metadataKey(value) {
    return String(value || "").normalize("NFKC").replace(/[^\p{L}\p{N}]/gu, "").toLocaleLowerCase("ko-KR");
  }

  function numberValue(record, aliases) {
    const raw = firstValue(record, aliases);
    const value = Number(String(raw || "").replace(/[^0-9.-]/g, ""));
    return Number.isFinite(value) ? value : 0;
  }

  function productMetadata(record) {
    record = unwrapProductRecord(record);
    const categories = [1, 2, 3, 4]
      .map((index) => firstValue(record, [
        `category${index}Name`, `category${index}Nm`, `category${index}`,
      ]))
      .map(String)
      .filter(Boolean);
    const brand = String(firstValue(record, ["brandName", "brandNm", "brand"]));
    const maker = String(firstValue(record, ["makerName", "makerNm", "maker"]));
    const excludedSpecs = new Set([brand, maker].map(metadataKey).filter(Boolean));
    const specs = asStringList(firstValue(record, [
      "characterValue", "characteristic", "characteristics", "spec", "specs", "attributeValue", "attributeValues",
    ])).filter((value) => !excludedSpecs.has(metadataKey(value)));
    const nestedTerms = record?.nluInfo?.nluTerms;
    const tags = asStringList(firstValue(record, [
      "manuTag", "manuTags", "searchTag", "searchTags", "terms", "nluTerms", "keepWord", "tags", "tagList",
    ]) || nestedTerms);
    return {
      shippingFee: numberValue(record, ["deliveryFeeContent", "deliveryFee", "shippingFee", "deliveryPrice", "baseDeliveryFee"]),
      purchaseCount: numberValue(record, [
        "purchaseCnt", "purchaseCount", "sixMonthPurchaseCount", "purchaseCnt6m", "salesAmount", "recentSaleCount", "saleCount",
      ]),
      reviewCount: numberValue(record, ["reviewCount", "reviewCountLog", "reviewCnt", "reviewCntSum", "totalReviewCount"]),
      registrationDate: String(firstValue(record, ["openDate", "registrationDate", "registeredDate", "productOpenDate"])),
      brand,
      maker,
      categoryPath: categories.join(" > "),
      specs,
      tags,
    };
  }

  // 가격비교 카탈로그 카드의 "쇼핑몰별 최저가" 목록(최저가순 상위 5곳)과 전체 판매처 수.
  // lowMallList 각 항목: { mallSeq(판매처 번호), mallPid(그 판매처의 상품번호), price, chnlName/name }.
  // 일반 상품 레코드에는 없으므로 빈 객체를 돌려줘 저장 데이터가 불어나지 않게 한다.
  function catalogMallInfo(record) {
    record = unwrapProductRecord(record);
    const list = Array.isArray(record?.lowMallList) ? record.lowMallList : [];
    if (!list.length) return {};
    return {
      catalogMalls: list.map((mall) => ({
        mallSeq: String(mall?.mallSeq ?? ""),
        mallPid: String(mall?.mallPid ?? ""),
        price: Number(String(mall?.price ?? "").replace(/[^0-9.-]/g, "")) || 0,
        name: String(mall?.chnlName || mall?.name || ""),
      })),
      catalogMallCount: Number(record?.mallCount) || list.length,
    };
  }

  function productShapeScore(record) {
    if (!record || Array.isArray(record) || typeof record !== "object") return 0;
    record = unwrapProductRecord(record);
    const title = firstValue(record, ["productTitle", "productName", "prodName", "title"]);
    const productCode = firstValue(record, ["channelProductNo", "chnlProdNo", "chnl_prod_no", "productId", "id"]);
    const naverProductId = firstValue(record, ["nvMid", "nv_mid", "catalogNvMid", "catalog_nv_mid"]);
    const price = firstValue(record, ["price", "lowPrice", "salePrice"]);
    const mallName = firstValue(record, ["mallName", "mallNm", "storeName"]);
    const image = firstValue(record, ["imageUrl", "image_url", "image", "imageSrc"]);
    return (title ? 4 : 0)
      + (productCode || naverProductId ? 4 : 0)
      + (price !== "" ? 1 : 0)
      + (mallName ? 1 : 0)
      + (image ? 1 : 0);
  }

  function findBestProductArray(root) {
    const candidates = [];
    const visited = new Set();
    function visit(value, path, depth) {
      if (!value || typeof value !== "object" || depth > 18 || visited.has(value)) return;
      visited.add(value);
      if (Array.isArray(value)) {
        const shaped = value.filter((item) => productShapeScore(item) >= 8);
        if (shaped.length) {
          const average = shaped.reduce((sum, item) => sum + productShapeScore(item), 0) / shaped.length;
          const pathBonus = /product|shopping|search|item|list/i.test(path) ? 20 : 0;
          candidates.push({ records: value, path, score: shaped.length * 12 + average + pathBonus });
        }
        value.forEach((item, index) => visit(item, `${path}[${index}]`, depth + 1));
        return;
      }
      Object.entries(value).forEach(([key, child]) => visit(child, path ? `${path}.${key}` : key, depth + 1));
    }
    visit(root, "", 0);
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0] || null;
  }

  function findProductArrays(root) {
    const candidates = [];
    const visited = new Set();
    function visit(value, path, depth) {
      if (!value || typeof value !== "object" || depth > 18 || visited.has(value)) return;
      visited.add(value);
      if (Array.isArray(value)) {
        const shaped = value.filter((item) => productShapeScore(item) >= 8);
        if (shaped.length) candidates.push({ records: value, path, shapedCount: shaped.length });
        value.forEach((item, index) => visit(item, `${path}[${index}]`, depth + 1));
        return;
      }
      Object.entries(value).forEach(([key, child]) => visit(child, path ? `${path}.${key}` : key, depth + 1));
    }
    visit(root, "", 0);
    return candidates;
  }

  function isNextDataAd(record) {
    record = unwrapProductRecord(record);
    const group = String(firstValue(record, ["contentsGrp", "contentsGroup", "group", "adGroup"])).toLowerCase();
    const type = String(firstValue(record, ["contentsType", "type", "adType"])).toLowerCase();
    const inventory = String(firstValue(record, ["inventory", "shpInventory"])).toLowerCase();
    const adFlag = firstValue(record, ["isAd", "ad", "advertisement"]);
    const adId = firstValue(record, ["adId", "nadId", "adProductId"]);
    // "슈퍼적립광고"(2026-12 확인): 화면에 '광고' 버튼이 붙고 전용 슬롯(superSavingProduct,
    // inventory lst*P)에 노출되는 광고인데, 데이터상 isAd/adId/group은 일반 상품(prod, is_ad false)과
    // 똑같고 organic_expose_order까지 부여돼 있어 기존 조건에 안 걸려 1위로 잡혔다. 레코드에서
    // 구별되는 값은 promotion의 "SUPER_POINT_<번호>" 뿐이다.
    const promotion = String(firstValue(record, ["promotion", "promGrpId", "promotionGroupId"]));
    const superPointAd = /SUPER_POINT/i.test(promotion);
    return adFlag === true || adFlag === 1 || adFlag === "Y" || adFlag === "y"
      || group === "ad" || type === "sa_prod" || /^lst\*a/.test(inventory) || !!adId || superPointAd;
  }

  function parseNextDataProducts(root, pageIndex) {
    const candidate = findBestProductArray(root);
    if (!candidate) return { products: [], path: "" };
    const enrichment = new Map();
    findProductArrays(root).forEach(({ records }) => {
      records.forEach((rawRecord) => {
        if (productShapeScore(rawRecord) < 8) return;
        const record = unwrapProductRecord(rawRecord);
        const keys = [
          firstValue(record, ["channelProductNo", "chnlProdNo", "chnl_prod_no", "productId", "id"]),
          firstValue(record, ["nvMid", "nv_mid", "catalogNvMid", "catalog_nv_mid", "productId", "id"]),
        ].filter(Boolean).map(String);
        keys.forEach((key) => {
          const current = enrichment.get(key) || {};
          enrichment.set(key, { ...current, ...record });
        });
      });
    });
    // 네이버가 같은 상품을 광고 슬롯(adId 있는 레코드)으로 한 번 더 앞쪽에 끼워 넣고 바로
    // 뒤에 진짜 정품(비광고) 레코드를 또 넣는 경우가 있다(2026-08-07, "아이소핑크" 실측 —
    // 같은 channelProductNo가 adId 있는 레코드로 먼저 나오고 그다음이 진짜 정품). 아래
    // "먼저 나온 걸 기준으로 dedup"하는 로직이 이 광고용 중복을 먼저 만나 그 키를 선점해
    // 버리면, 뒤따라오는 진짜 정품 레코드가 통째로 dedup에서 밀려서 화면엔 광고 표시가
    // 전혀 없는데도 광고로 잡혀 순위에서 빠지는 결과가 나왔다(단열코리아/극동씨앤씨/나라단열
    // 3개가 통째로 순위에서 사라진 사례로 확인). 같은 키에 정품 레코드가 하나라도 있으면
    // 항상 그걸 쓰도록, 광고용 중복 레코드는 미리 걸러낸다.
    const organicKeys = new Set();
    candidate.records.forEach((rawRecord) => {
      const raw = unwrapProductRecord(rawRecord);
      const rawKey = String(firstValue(raw, ["channelProductNo", "chnlProdNo", "chnl_prod_no", "productId", "id"])).trim()
        || String(firstValue(raw, ["nvMid", "nv_mid", "catalogNvMid", "catalog_nv_mid", "productId", "id"])).trim();
      if (rawKey && !isNextDataAd(raw)) organicKeys.add(rawKey);
    });

    const seen = new Set();
    let localOrganicOrder = 0;
    const products = [];
    candidate.records.forEach((rawBaseRecord, pagePosition) => {
      const baseRecord = unwrapProductRecord(rawBaseRecord);
      const baseCode = String(firstValue(baseRecord, ["channelProductNo", "chnlProdNo", "chnl_prod_no", "productId", "id"])).trim();
      const baseNaverId = String(firstValue(baseRecord, ["nvMid", "nv_mid", "catalogNvMid", "catalog_nv_mid", "productId", "id"])).trim();
      const baseKey = baseCode || baseNaverId;
      if (baseKey && isNextDataAd(baseRecord) && organicKeys.has(baseKey)) return; // 정품이 따로 있는 광고용 중복은 건너뛴다
      const record = unwrapProductRecord(enrichment.get(baseCode) || enrichment.get(baseNaverId) || baseRecord);
      if (productShapeScore(record) < 8) return;
      const productCode = String(firstValue(record, ["channelProductNo", "chnlProdNo", "chnl_prod_no"])).trim();
      const naverProductId = String(firstValue(record, ["nvMid", "nv_mid", "catalogNvMid", "catalog_nv_mid", "productId", "id"])).trim();
      const key = productCode || naverProductId;
      if (!key || seen.has(key)) return;
      seen.add(key);
      // isAd는 여러 배열에 걸쳐 병합된 enrichment record가 아니라 이 포지션의 원본
      // baseRecord로 판정한다 — enrichment가 다른 곳(광고 중복 등)의 adId를 끌어와
      // 진짜 정품 레코드까지 오염시키는 걸 막는다(위와 같은 원인, 2026-08-07).
      const isAd = isNextDataAd(baseRecord);
      if (!isAd) localOrganicOrder += 1;
      const rawOrder = firstValue(record, ["organicExposeOrder", "organic_expose_order", "exposeOrder", "rank"]);
      const metadata = productMetadata(record);
      products.push({
        isAd,
        rank: isAd ? null : resolveOrganicRank(rawOrder, pageIndex, localOrganicOrder),
        pagePosition: pagePosition + 1,
        productCode,
        naverProductId,
        title: String(firstValue(record, ["productTitle", "productName", "prodName", "title"])),
        price: Number(firstValue(record, ["price", "lowPrice", "salePrice"])) || 0,
        image: String(firstValue(record, ["imageUrl", "image_url", "image", "imageSrc", "imageUrlLow"])),
        link: String(firstValue(record, ["productUrl", "mallProductUrl", "crUrl", "link", "url"])),
        channelNo: String(firstValue(record, ["channelNo", "chnlNo", "chnl_no"])),
        providerId: String(firstValue(record, ["providerId", "mallSeq", "mallNo", "provider_id"])),
        mallName: String(firstValue(record, ["mallName", "mallNm", "storeName"])),
        ...metadata,
        ...catalogMallInfo(record),
      });
    });
    return { products, path: candidate.path };
  }

  function productKeys(product) {
    return [product?.productCode, product?.naverProductId]
      .filter(Boolean)
      .map(String);
  }

  function mergeProductSources(nextProducts, domProducts) {
    const nextList = Array.isArray(nextProducts) ? nextProducts : [];
    const domList = Array.isArray(domProducts) ? domProducts : [];
    const domById = new Map();
    domList.forEach((product) => {
      productKeys(product).forEach((key) => domById.set(key, product));
    });

    const usedDom = new Set();
    const merged = nextList.map((next) => {
      const dom = productKeys(next).map((key) => domById.get(key)).find(Boolean);
      if (!dom) return { ...next };
      usedDom.add(dom);
      return {
        ...next,
        ...dom,
        isAd: dom.isAd,
        rank: Number.isFinite(dom.rank) ? dom.rank : next.rank,
        productCode: dom.productCode || next.productCode || "",
        naverProductId: dom.naverProductId || next.naverProductId || "",
        title: dom.title || next.title || "",
        price: dom.price || next.price || 0,
        image: dom.image || next.image || "",
        link: dom.link || next.link || "",
        channelNo: dom.channelNo || next.channelNo || "",
        providerId: dom.providerId || next.providerId || "",
        mallName: dom.mallName || next.mallName || "",
        shippingFee: dom.shippingFee || next.shippingFee || 0,
        purchaseCount: dom.purchaseCount || next.purchaseCount || 0,
        reviewCount: dom.reviewCount || next.reviewCount || 0,
        registrationDate: dom.registrationDate || next.registrationDate || "",
        brand: dom.brand || next.brand || "",
        maker: dom.maker || next.maker || "",
        categoryPath: dom.categoryPath || next.categoryPath || "",
        specs: dom.specs?.length ? dom.specs : (next.specs || []),
        tags: dom.tags?.length ? dom.tags : (next.tags || []),
        storeMatched: !!dom.storeMatched,
      };
    });

    domList.forEach((product) => {
      if (!usedDom.has(product)) merged.push({ ...product });
    });
    return merged;
  }

  const api = {
    toDetailMap,
    isAdRecord,
    resolveOrganicRank,
    isMainListSlot,
    findBestProductArray,
    findProductArrays,
    productMetadata,
    unwrapProductRecord,
    parseNextDataProducts,
    mergeProductSources,
  };
  root.RankParser = api;
  if (typeof module !== "undefined" && module.exports) module.exports = api;
})(typeof globalThis !== "undefined" ? globalThis : this);
