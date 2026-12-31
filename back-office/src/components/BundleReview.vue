<script setup lang="ts">
type Amounts={amountMinor:string;discountMinor:string}
type Item=Amounts&{application:string;name:string;revision:number;trialDays:number;published:boolean;listAmountMinor:string;eligibleForSale:boolean;validUntil:number}
export type Breakdown=Amounts&{subtotalMinor:string;lines:Item[];discountBps:number;eligibleForSale:boolean;source:'published'|'latest';fingerprint:string}
defineProps<{result:Breakdown}>()
function yuan(amount:string) {
  const digits=amount.padStart(3,'0')
  return '¥'+digits.slice(0,-2)+'.'+digits.slice(-2)
}
</script>
<template>
  <section aria-label="组合价格明细" class="breakdown">
    <h4>{{result.source==='latest'?'最新修订试算（可能含草稿）':'已发布单价试算'}} · 优惠 {{result.discountBps/100}}%</h4>
    <p class="amount">组合总价 {{yuan(result.amountMinor)}} <small>单买 {{yuan(result.subtotalMinor)}} · 节省 {{yuan(result.discountMinor)}}</small></p>
    <div class="line" v-for="item in result.lines" :key="item.application">
      <div><strong>{{item.name}}</strong><br>修订 {{item.revision}} · {{item.published?'已发布':'草稿'}} · {{item.trialDays?('单独试用 '+item.trialDays+' 天'):'无试用'}}</div>
      <div>{{yuan(item.listAmountMinor)}} − {{yuan(item.discountMinor)}} = <strong>{{yuan(item.amountMinor)}}</strong><br>
        <span :class="{warning:!item.eligibleForSale}">{{item.eligibleForSale?'成本复核通过':item.validUntil<=Date.now()?'成本证据已过期':'低于成本要求或证据需复核'}}</span></div>
    </div>
    <p>按各应用单价分摊优惠，精确到分。试算不发布价格、不启动试用，也不收款。</p>
  </section>
</template>
<style scoped>
.breakdown{background:#f3f7fe;padding:16px;border:1px solid #d6e3f7;border-radius:10px;line-height:1.6;overflow-wrap:anywhere}
h4,p{margin:4px 0}.amount{font-size:21px;font-weight:600;color:#163c87}.amount small{font-size:14px;font-weight:400;display:inline-block}
.line{display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px 20px;padding:12px 0;border-top:1px solid #d6e3f7}
.warning{color:#983916;font-weight:600}
</style>
