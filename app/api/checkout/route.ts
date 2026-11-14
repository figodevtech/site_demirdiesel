import { automaticShippingEnabled } from '@/lib/melhor-envio-oauth';
import { getCardFees } from '@/lib/asaas-fees';
import { quoteShipping, ShippingQuoteError, SHIPPING_UNAVAILABLE_MESSAGE } from '@/lib/shipping-quote';
import { parseCheckoutCard } from "@/lib/checkout-card";
import { getCheckoutPolicy } from '@/lib/erp-checkout-policy';
import { installmentQuoteForItems, qualifiesForFreeShipping } from '@/lib/checkout-policy';
import { saveCheckoutCard } from '@/lib/save-checkout-card';
import { attemptIdentity, resumeCheckout, bindCheckoutPayment, checkoutFailed } from '@/lib/checkout-attempt';
import { erpCheckout, InventoryError } from '@/lib/erp-checkout';
import { NextResponse } from "next/server";
import { supabaseAdmin } from "@/lib/supabase/admin";
import { createClient } from "@/lib/supabase/server";
import { siteConfig } from "@/lib/site-config";
import {
  AsaasApiError,
  createAsaasCustomer,
  disableAsaasCustomerNotifications,
  createAsaasPayment,
  findAsaasCustomer,
} from "@/lib/asaas";
import { getStorePaymentConfig } from "@/lib/store-payment-config";
import { isPickupEligible, type DeliveryMethod } from "@/lib/shipping";
import {
  isAsaasBillingType,
  PAYMENT_METHOD_LABELS,
} from "@/lib/payment-methods";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface RequestItem {
  productId?: number | string;
  id?: number | string;
  product?: { id: number | string; price?: number };
  quantity: number;
}

function clientIp(request: Request) {
  const forwarded = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return forwarded || request.headers.get("x-real-ip") || "127.0.0.1";
}

/**
 * Autentica o usuário de forma robusta no servidor:
 * 1. Tenta cookies da sessão Supabase (SSR)
 * 2. Tenta header Authorization: Bearer <token>
 */
async function getAuthenticatedUser(request: Request) {
  try {
    const supabase = await createClient();
    const {
      data: { user },
      error,
    } = await supabase.auth.getUser();
    if (user && !error) return user;
  } catch {
    // Falha silenciosa para tentar via header
  }

  const authHeader = request.headers.get("authorization");
  if (authHeader && authHeader.startsWith("Bearer ")) {
    const token = authHeader.substring(7).trim();
    if (token) {
      const {
        data: { user },
        error,
      } = await supabaseAdmin.auth.getUser(token);
      if (user && !error) return user;
    }
  }

  return null;
}

export async function POST(request: Request) {
  try {
    // 1. AUTENTICAR NO SERVIDOR (Prioridade 1)
    const user = await getAuthenticatedUser(request);
    if (!user) {
      return NextResponse.json(
        { error: "NAO_AUTENTICADO", message: "Faça login para continuar o checkout." },
        { status: 401 }
      );
    }

    // Buscar perfil de cliente vinculado ao auth.uid()
    const { data: cliente, error: clienteError } = await supabaseAdmin
      .from("cliente")
      .select("id, nomerazaosocial, email, cpfcnpj, telefone, user_id, asaas_customer_id")
      .eq("user_id", user.id)
      .maybeSingle();

    if (clienteError || !cliente) {
      return NextResponse.json(
        {
          error: "PERFIL_NAO_ENCONTRADO",
          message: "Perfil de cliente não encontrado. Complete seu cadastro antes de finalizar a compra.",
        },
        { status: 403 }
      );
    }

    // 2. VALIDAÇÃO ESTRITA DE DADOS DO CLIENTE NO SERVIDOR (Prioridade 2)
    // Dados do cliente vêm EXCLUSIVAMENTE do banco de dados (auth.uid() -> cliente).
    // O backend NÃO aceita documento, telefone, nome ou email enviados no body.
    // Não inventar DDD nem telefone. Se faltar dado obrigatório, retornar erro claro solicitando atualização.
    const cleanDoc = String(cliente.cpfcnpj || "").replace(/\D/g, "");
    if (!cleanDoc || (cleanDoc.length !== 11 && cleanDoc.length !== 14)) {
      return NextResponse.json(
        {
          error: "CADASTRO_INCOMPLETO_DOCUMENTO",
          message: "Seu cadastro precisa de um CPF ou CNPJ válido para gerar a cobrança. Por favor, atualize seus dados na página Minha Conta.",
        },
        { status: 400 }
      );
    }
    const cleanPhone = String(cliente.telefone || "").replace(/\D/g, "");
    if (!cleanPhone || cleanPhone.length < 10 || cleanPhone.length > 11) {
      return NextResponse.json(
        {
          error: "CADASTRO_INCOMPLETO_TELEFONE",
          message: "Seu cadastro precisa de um telefone celular válido com DDD (10 ou 11 dígitos). Por favor, atualize seus dados na página Minha Conta.",
        },
        { status: 400 }
      );
    }
    const customerName = String(cliente.nomerazaosocial || "").trim();
    if (!customerName) {
      return NextResponse.json(
        {
          error: "CADASTRO_INCOMPLETO_NOME",
          message: "Nome ou Razão Social não informado no cadastro. Por favor, atualize seus dados na página Minha Conta.",
        },
        { status: 400 }
      );
    }

    const customerEmail = String(cliente.email || user.email || "").trim().toLowerCase();
    if (!customerEmail || !customerEmail.includes("@")) {
      return NextResponse.json(
        {
          error: "CADASTRO_INCOMPLETO_EMAIL",
          message: "E-mail de contato inválido no cadastro. Por favor, atualize seus dados na página Minha Conta.",
        },
        { status: 400 }
      );
    }

    const body = await request.json().catch(() => ({}));
    const { addressId, items } = body || {};
    const deliveryMethod: DeliveryMethod = body?.deliveryMethod === "pickup" ? "pickup" : "delivery";
    const debit = body?.billingType === 'DEBIT_CARD';
    const billingType = debit ? 'CREDIT_CARD' : body?.billingType;
    const installmentCount = body?.installmentCount ?? 1;
    if(!Number.isInteger(installmentCount)||installmentCount<1||installmentCount>12||(installmentCount>1&&(billingType!=='CREDIT_CARD'||debit)))return NextResponse.json({message:'Quantidade de parcelas indisponivel.'},{status:422});
    const savedCardId = String(body?.savedCardId || "").trim();

    if (!isAsaasBillingType(billingType) || billingType === "BOLETO") {
      return NextResponse.json(
        {
          error: "FORMA_PAGAMENTO_INVALIDA",
          message: "Selecione Pix ou cart\u00e3o de cr\u00e9dito para continuar.",
        },
        { status: 400 },
      );
    }

    const transparent = !debit && body?.transparent === true;
    const card = billingType === 'CREDIT_CARD' && !savedCardId && transparent ? parseCheckoutCard(body.card) : null;
    if(billingType==='CREDIT_CARD'&&!savedCardId&&transparent&&!card)return NextResponse.json({message:'Confira os dados do cartao.'},{status:422});
    const paymentMethodLabel = debit ? 'Cartão de débito' : PAYMENT_METHOD_LABELS[billingType];

    if (savedCardId && (billingType !== "CREDIT_CARD" || debit)) {
      return NextResponse.json(
        { error: "CARTAO_INVALIDO", message: "Cartão salvo só pode ser usado no pagamento com cartão de crédito." },
        { status: 400 },
      );
    }

    let savedCard: {
      provider_customer_id: string;
      provider_card_token: string;
    } | null = null;

    if (savedCardId) {
      const { data, error } = await supabaseAdmin
        .from("customer_payment_card")
        .select("provider_customer_id, provider_card_token")
        .eq("id", savedCardId)
        .eq("cliente_id", cliente.id)
        .eq("user_id", user.id)
        .maybeSingle();

      if (error || !data) {
        return NextResponse.json(
          { error: "CARTAO_NAO_ENCONTRADO", message: "O cartão salvo selecionado não está mais disponível." },
          { status: 404 },
        );
      }
      savedCard = data;
    }

    if (!items || !Array.isArray(items) || items.length === 0) {
      return NextResponse.json(
        { error: "CARRINHO_VAZIO", message: "O carrinho está vazio." },
        { status: 400 }
      );
    }

    // 2. VALIDAR ENDEREÇO AUTORITATIVO NO BANCO (Prioridade 1)
    // O frontend deve enviar apenas addressId. Não confiar em endereço cru do cliente.
    if (!addressId) {
      return NextResponse.json(
        { error: "ENDERECO_OBRIGATORIO", message: "Selecione um endereço de entrega." },
        { status: 400 }
      );
    }

    const { data: addressRow, error: addressError } = await supabaseAdmin
      .from("cliente_endereco")
      .select("id, cliente_id, logradouro, numero, complemento, bairro, cidade, estado, cep")
      .eq("id", addressId)
      .eq("cliente_id", cliente.id)
      .maybeSingle();

    if (addressError || !addressRow) {
      return NextResponse.json(
        {
          error: "ENDERECO_NAO_AUTORIZADO",
          message: "O endereço selecionado não pertence ao cliente autenticado.",
        },
        { status: 403 }
      );
    }

    if (
      deliveryMethod === "pickup" &&
      !isPickupEligible({ city: addressRow.cidade, state: addressRow.estado })
    ) {
      return NextResponse.json(
        {
          error: "RETIRADA_INDISPONIVEL",
          message: "A retirada no local está disponível somente para João Pessoa e cidades próximas habilitadas.",
        },
        { status: 400 },
      );
    }

    // 3. AGRUPAR PRODUTOS DUPLICADOS ANTES DA VALIDAÇÃO (Prioridade 4)
    // Ex: produto 10 qtd 2 + produto 10 qtd 3 => produto 10 qtd 5
    const consolidatedMap = new Map<number, number>();

    for (const it of items as RequestItem[]) {
      const rawId = it.productId || it.product?.id || it.id;
      const numId = Number(rawId);
      const qty = Math.max(1, Math.floor(Number(it.quantity) || 1));

      if (!numId || isNaN(numId) || numId <= 0) {
        return NextResponse.json(
          { error: "ITEM_INVALIDO", message: "Identificador de produto inválido no carrinho." },
          { status: 400 }
        );
      }

      consolidatedMap.set(numId, (consolidatedMap.get(numId) || 0) + qty);
    }

    const identity = attemptIdentity(body.checkoutAttemptId, Number(cliente.id), addressId, deliveryMethod, billingType, savedCardId, consolidatedMap, body.shippingServiceId ? {installmentCount,debit,shippingServiceId:body.shippingServiceId,expectedShipping:body.expectedShipping} : installmentCount>1||debit ? {installmentCount,debit} : undefined);
    const resumed = await resumeCheckout(identity.attempt, Number(cliente.id), identity.hash);
    if (resumed) return resumed;

    const uniqueProductIds = Array.from(consolidatedMap.keys());
    if (uniqueProductIds.length === 0) {
      return NextResponse.json(
        { error: "CARRINHO_VAZIO", message: "Nenhum produto válido no carrinho." },
        { status: 400 }
      );
    }

    // 4. CONSULTA AUTORITATIVA NO BANCO DE DADOS
    const { data: dbProducts, error: dbError } = await supabaseAdmin
      .from("produto")
      .select("id, titulo, tituloMarketplace, precovenda, estoque, is_deleted, visible")
      .in("id", uniqueProductIds);

    if (dbError) {
      console.error("[checkout] Erro ao consultar produtos no banco:", dbError);
      return NextResponse.json(
        { error: "ERRO_CATALOGO", message: "Falha ao validar produtos no catálogo." },
        { status: 500 }
      );
    }

    const dbProductMap = new Map<number, NonNullable<typeof dbProducts>[number]>();
    (dbProducts || []).forEach((p) => dbProductMap.set(p.id, p));

    // 5. VALIDA CADA ITEM (existência, exclusão, exibição e estoque agregado)
    interface ValidatedItem {
      id: number;
      name: string;
      unitPrice: number;
      quantity: number;
      subtotal: number;
    }

    const validatedItems: ValidatedItem[] = [];

    for (const [productId, quantity] of consolidatedMap.entries()) {
      const p = dbProductMap.get(productId);

      if (!p) {
        return NextResponse.json(
          {
            error: "PRODUTO_NAO_ENCONTRADO",
            message: `Produto #${productId} não foi encontrado no estoque.`,
          },
          { status: 404 }
        );
      }

      const prodName = (p.tituloMarketplace || p.titulo || `Peça #${p.id}`).trim();

      if (p.is_deleted === true || p.visible === false) {
        return NextResponse.json(
          {
            error: "PRODUTO_INDISPONIVEL",
            message: `O componente "${prodName}" não está mais disponível para venda online.`,
          },
          { status: 400 }
        );
      }

      const currentStock = Math.max(0, Number(p.estoque) || 0);
      if (currentStock < quantity) {
        return NextResponse.json(
          {
            error: "ESTOQUE_INSUFICIENTE",
            message: `Estoque insuficiente para "${prodName}". Disponível: ${currentStock} unidade(s). Solicitado (total agrupado): ${quantity}.`,
          },
          { status: 409 }
        );
      }

      const realPrice = Number(p.precovenda) || 0;
      if (realPrice <= 0) {
        return NextResponse.json(
          {
            error: "PRECO_SOB_CONSULTA",
            message: `O componente "${prodName}" está sob consulta técnica. Entre em contato pelo WhatsApp para orçamento.`,
          },
          { status: 400 }
        );
      }

      const itemSubtotal = realPrice * quantity;
      validatedItems.push({
        id: p.id,
        name: prodName,
        unitPrice: realPrice,
        quantity,
        subtotal: itemSubtotal,
      });
    }

    // 6. RECALCULA SUBTOTAL E TOTAL NO SERVIDOR
    const serverSubtotal = validatedItems.reduce((acc, it) => acc + it.subtotal, 0);
    const {policies,revision:policyRevision,available:policyAvailable,freeShippingMinimumCents}=await getCheckoutPolicy(validatedItems.map(it=>it.id));
    if(billingType==='CREDIT_CARD'&&!debit&&!policyAvailable)return NextResponse.json({message:'Não foi possível conferir as regras do cartão. Tente novamente ou escolha Pix.'},{status:503});
    let shipping: {mode:string;id?:number;name?:string;company?:string;price:number|null;days?:number;quotedAt?:string;merchantShippingProductIds?:number[]}={mode:deliveryMethod==='pickup'?'pickup':'manual',price:deliveryMethod==='pickup'?0:null};
    if(deliveryMethod==='delivery'&&!policyAvailable)return NextResponse.json({message:SHIPPING_UNAVAILABLE_MESSAGE},{status:503});
    const thresholdFreeShipping = policyAvailable && qualifiesForFreeShipping(serverSubtotal, freeShippingMinimumCents);
    const allFreeShipping=policyAvailable&&(thresholdFreeShipping||validatedItems.every(item=>policies[String(item.id)]?.freeShipping===true));
    if(deliveryMethod==='delivery'&&allFreeShipping){
      if(body.shippingServiceId!==999999||body.expectedShipping!==0)return NextResponse.json({message:'Atualize as condições de envio antes de pagar.'},{status:409});
      shipping={mode:'free',name:'Frete grátis: envio escolhido e pago pela loja',price:0};
    }else if(deliveryMethod==='delivery'&&await automaticShippingEnabled()){
      try{
        const result=await quoteShipping(String(addressRow.cep||'').replace(/\D/g,''),validatedItems.map(it=>({productId:it.id,quantity:it.quantity})));
        if(result.environment==='sandbox'&&process.env.ASAAS_ENVIRONMENT?.trim()==='production')return NextResponse.json({message:SHIPPING_UNAVAILABLE_MESSAGE},{status:503});
        const selected=result.options.find(option=>option.id===body.shippingServiceId);
        if(!selected||!Number.isFinite(body.expectedShipping)||Math.round(selected.price*100)!==Math.round(body.expectedShipping*100))return NextResponse.json({message:'O frete mudou. Atualize a cotação e selecione novamente o serviço antes de pagar.'},{status:409});
        shipping={mode:'melhor_envio',...selected,quotedAt:result.quotedAt};
      }catch(error){if(error instanceof ShippingQuoteError&&error.publicMessage!==error.message)console.warn('[checkout/shipping]',{message:error.message,status:error.status});return NextResponse.json({message:error instanceof ShippingQuoteError?error.publicMessage:SHIPPING_UNAVAILABLE_MESSAGE},{status:error instanceof ShippingQuoteError?error.status:503});}
    }
    if(deliveryMethod==='delivery'&&body.shippingServiceId===999999&&!allFreeShipping)return NextResponse.json({message:'O carrinho n?o atende mais ?s condi??es de frete gr?tis. Atualize a cota??o.'},{status:409});
    if(deliveryMethod==='delivery')shipping.merchantShippingProductIds=validatedItems.filter(item=>thresholdFreeShipping||policies[String(item.id)]?.freeShipping===true).map(item=>item.id);
    // Pix and hosted debit do not use the credit-card fee policy.
    const paymentPolicies=billingType==='CREDIT_CARD'&&!debit?policies:Object.fromEntries(Object.entries(policies).map(([id,policy])=>[id,{...policy,feeMode:'absorbed' as const}]));
    let fees=null;
    if(Object.values(paymentPolicies).some(p=>p.feeMode!=='absorbed')){
      try{fees=await getCardFees();}catch{return NextResponse.json({message:'Não foi possível conferir as taxas do cartão. Tente novamente ou escolha Pix.'},{status:503});}
    }
    let quote;
    try{quote=installmentQuoteForItems(validatedItems.map(it=>({productId:it.id,total:it.subtotal})),installmentCount,paymentPolicies,fees,shipping.price||0);}catch{return NextResponse.json({message:'As parcelas selecionadas não estão disponíveis. Atualize as opções.'},{status:422});}
    if((installmentCount>1||fees||(shipping.mode==='melhor_envio'||shipping.mode==='free'))&&(!Number.isFinite(body.expectedTotal)||Math.round(body.expectedTotal*100)!==Math.round(quote.total*100)))return NextResponse.json({message:'As condições mudaram. Confira o novo total antes de pagar.'},{status:409});
    const serverTotal = quote.total;
    const totalCents = Math.round(serverTotal * 100);

    if (totalCents <= 0) {
      return NextResponse.json(
        { error: "VALOR_INVALIDO", message: "Valor total do pedido inválido." },
        { status: 400 }
      );
    }

    // 7. REGISTRA A TENTATIVA ATOMICAMENTE, SEM CRIAR VENDA OU ITENS.
    const enderecoSnapshot = {
      id: addressRow.id,
      logradouro: addressRow.logradouro,
      numero: addressRow.numero,
      complemento: addressRow.complemento,
      bairro: addressRow.bairro,
      cidade: addressRow.cidade,
      estado: addressRow.estado,
      cep: addressRow.cep,
      deliveryMethod,
      shipping,
      deliveryLabel: deliveryMethod === "pickup" ? "Retirada no local" : "Entrega no endereço",
      pickupAddress: deliveryMethod === "pickup" ? siteConfig.address.full : null,
    };

    const orderItemsPayload = validatedItems.map((it) => ({
      produtoid: it.id,
      quantidade: it.quantity,
      sub_total: it.subtotal,
      valor_total: it.subtotal,
      valor_desconto: 0,
      tipo_desconto: null,
    }));

    const { data: attemptResult, error: rpcError } = await supabaseAdmin.rpc("fn_start_checkout", {
      p_attempt: identity.attempt,
      p_cliente: cliente.id,
      p_hash: identity.hash,
      p_billing: billingType,
      p_address: enderecoSnapshot,
      p_items: orderItemsPayload,
      p_subtotal: serverSubtotal,
      p_total: serverTotal,
      p_method: paymentMethodLabel,
    });

    const orderId = Number(attemptResult?.orderId);
    if (rpcError?.message?.includes('CHECKOUT_CUTOVER_PENDING')) return NextResponse.json({message:'O checkout está em atualização. Tente novamente em instantes.'},{status:503});
    if (rpcError || !orderId) {
      console.error("[checkout] Erro crítico ao criar pedido atômico (RPC):", rpcError);
      return NextResponse.json(
        {
          error: "ERRO_CRIACAO_VENDA",
          message: "Não foi possível registrar o pedido no banco de dados.",
        },
        { status: 500 }
      );
    }

    if (!attemptResult.started) {
      const existing = await resumeCheckout(attemptResult.attemptId || identity.attempt, Number(cliente.id), identity.hash);
      if (existing) return existing;
      throw new Error('Não foi possível retomar o pedido. Consulte seus pedidos.');
    }

    // 8. CRIA A COBRANÇA APÓS REGISTRAR A TENTATIVA E RESERVAR NO ERP.
    // SEGURANÇA: return_url estritamente ancorado na URL oficial configurada do site.
    // Allowlist explícita por ambiente para suportar homologação/desenvolvimento sem permitir domínios arbitrários.
    const configuredBaseUrl = siteConfig.url.replace(/\/+$/, "");
    const allowedOrigins = new Set<string>([
      configuredBaseUrl,
      "https://demirdiesel.com.br",
      "https://www.demirdiesel.com.br",
    ]);

    if (process.env.NODE_ENV !== "production") {
      allowedOrigins.add("http://localhost:3000");
      allowedOrigins.add("http://127.0.0.1:3000");
    }

    const requestOrigin = request.headers.get("origin")?.replace(/\/+$/, "");
    const safeBaseUrl =
      requestOrigin && allowedOrigins.has(requestOrigin)
        ? requestOrigin
        : configuredBaseUrl;

    const returnUrl = `${safeBaseUrl}/sucesso?orderId=${orderId}`;

    try {
      await erpCheckout({action:'reserve',orderId,items:validatedItems.map(item=>({productId:item.id,quantity:item.quantity,unitPrice:item.unitPrice}))});
      const externalCustomerReference = `LOJA-CLIENTE-${cliente.id}`;
      // Customer IDs belong to the authenticated account/environment. Resolve
      // against that account instead of trusting a link saved with older keys.
      const existingCustomer = await findAsaasCustomer(cleanDoc, externalCustomerReference);
      let asaasCustomerId = existingCustomer?.id || "";

      if (!asaasCustomerId) {
        const asaasCustomer =
          (await createAsaasCustomer({
            name: customerName,
            cpfCnpj: cleanDoc,
            email: customerEmail,
            mobilePhone: cleanPhone,
            address: addressRow.logradouro,
            addressNumber: addressRow.numero,
            complement: addressRow.complemento || undefined,
            province: addressRow.bairro,
            postalCode: String(addressRow.cep || "").replace(/\D/g, ""),
            externalReference: externalCustomerReference,
            notificationDisabled: true,
          }));

        asaasCustomerId = asaasCustomer.id;
      } else if (existingCustomer?.notificationDisabled !== true) {
        // Disable paid billing messages before creating a charge for an existing customer.
        await disableAsaasCustomerNotifications(asaasCustomerId);
      }

      if (asaasCustomerId !== String(cliente.asaas_customer_id || "").trim()) {
        const { error: customerUpdateError } = await supabaseAdmin
          .from("cliente")
          .update({ asaas_customer_id: asaasCustomerId, updatedat: new Date().toISOString() })
          .eq("id", cliente.id);

        if (customerUpdateError) {
          throw new Error("Falha ao vincular o cliente local ao cadastro do Asaas.");
        }
      }

      if (savedCard && savedCard.provider_customer_id !== asaasCustomerId) {
        throw new Error("Este cartão foi salvo em outro cadastro de pagamento. Adicione o cartão novamente para usar nesta conta.");
      }

      const paymentConfig = await getStorePaymentConfig();
      if (!paymentConfig.enabled) {
        throw new Error("O checkout da loja está temporariamente pausado pela administração.");
      }

      const commissionPercent = paymentConfig.commissionPercent;
      const commissionWalletId = paymentConfig.commissionWalletId || "";
      const splitEnabled =
        paymentConfig.commissionEnabled &&
        commissionWalletId.length > 0 &&
        commissionPercent > 0;

      const paymentPayload: Record<string, unknown> = {
        customer: asaasCustomerId,
        billingType,
        value: Number(serverTotal.toFixed(2)),
        dueDate: new Date(Date.now() + 3 * 24 * 60 * 60 * 1000)
          .toISOString()
          .slice(0, 10),
        description: `Demir Diesel - Compra #${orderId}`,
        externalReference: String(orderId),
      };

      if(installmentCount>1){delete paymentPayload.value;paymentPayload.installmentCount=installmentCount;paymentPayload.totalValue=serverTotal;}
      if (savedCard) {
        paymentPayload.creditCardToken = savedCard.provider_card_token;
        paymentPayload.remoteIp = clientIp(request);
      } else if (card) {
        paymentPayload.creditCard=card;
        paymentPayload.creditCardHolderInfo={name:customerName,email:customerEmail,cpfCnpj:cleanDoc,postalCode:String(addressRow.cep||'').replace(/\D/g,''),addressNumber:addressRow.numero,addressComplement:addressRow.complemento||undefined,phone:cleanPhone,mobilePhone:cleanPhone};
        paymentPayload.remoteIp=clientIp(request);
      } else if (!transparent && new URL(returnUrl).protocol === "https:") {
        paymentPayload.callback = {
          successUrl: returnUrl,
          autoRedirect: true,
        };
      }

      if (splitEnabled) {
        paymentPayload.split = [
          {
            walletId: commissionWalletId,
            percentualValue: Number(commissionPercent.toFixed(4)),
          },
        ];
      }

      const {error: metadataError}=await supabaseAdmin.from('checkout_attempt').update({payment_meta:{installment_count:installmentCount,interest_amount:quote.interest,shipping,card_fee_snapshot:fees,checkout_policy_revision:policyRevision,debit,commission_percent:splitEnabled?commissionPercent:0,commission_wallet_id:splitEnabled?commissionWalletId:null,commission_config_revision:paymentConfig.revision}}).eq('order_id',orderId).eq('phase','PREPARING');
      if(metadataError)throw metadataError;
      const { error: sendingError } = await supabaseAdmin.rpc('fn_checkout_sending', {p_order:orderId,p_customer:asaasCustomerId});
      if (sendingError) throw sendingError;
      // Never retry this POST blindly: an HTTP timeout does not prove failure.
      const payment = await createAsaasPayment(paymentPayload);
      await bindCheckoutPayment(orderId,payment);
      const cardSaved=body.saveCard===true&&card ? await saveCheckoutCard(user.id,Number(cliente.id),asaasCustomerId,card,payment) : false;
      if (!payment.id || (!transparent && !savedCard && !payment.invoiceUrl)) {
        throw new Error("O Asaas não retornou os dados necessários da cobrança.");
      }

      return NextResponse.json({
        url: payment.invoiceUrl || null,
        directPayment: transparent || Boolean(savedCard),
        gatewayStatus: payment.status || "PENDING",
        cardSaved,
        cardSaveRequested: body.saveCard===true&&Boolean(card),
        installmentCount,
        interest:quote.interest,
        orderId,
        total: serverTotal,
        subtotal: serverSubtotal,
        billingType,
        paymentMethod: paymentMethodLabel,
      });
    } catch (paymentError) {
      let retryable = false;
      try { retryable = await checkoutFailed(orderId, paymentError instanceof AsaasApiError && [400,422].includes(paymentError.status)); }
      catch { console.error('[checkout] Conciliação de estoque pendente', {orderId}); }
      if (paymentError instanceof InventoryError) return NextResponse.json({error:'DISPONIBILIDADE',message:paymentError.message,orderId,retryable},{status:paymentError.status});
      const message =
        paymentError instanceof Error
          ? paymentError.message
          : "Falha ao gerar a cobrança no Asaas.";

      console.error("[checkout] Erro ao criar cobrança no Asaas:", paymentError);
      await supabaseAdmin
        .from("checkout_attempt")
        .update({
          last_error: `[Asaas Erro Cobrança] ${new Date().toISOString()} - ${message}`,
          updated_at: new Date().toISOString(),
        })
        .eq("order_id", orderId);

      const status =
        paymentError instanceof AsaasApiError &&
        paymentError.status >= 400 &&
        paymentError.status < 500
          ? 400
          : 502;

      return NextResponse.json(
        {
          error: "ERRO_ASAAS",
          retryable,
          message,
          orderId,
        },
        { status }
      );
    }
  } catch (err: unknown) {
    console.error("[checkout] Exceção no checkout:", err);
    const message = err instanceof Error ? err.message : "Erro interno de processamento.";
    return NextResponse.json(
      { error: "ERRO_INTERNO", message },
      { status: 500 }
    );
  }
}
