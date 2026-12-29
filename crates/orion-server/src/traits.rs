use orion_core::SleepBrief;
use std::collections::BTreeMap;
use std::future::Future;
use std::pin::Pin;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;

#[derive(Debug, Clone)]
pub struct OutboundEmail {
    pub to: String,
    pub code: String,
    pub discount_cents: i64,
    pub final_price_cents: i64,
    pub unsubscribe_token: String,
    pub idempotency_key: String,
    pub is_reminder: bool,
    pub brief_headline: String,
}

#[derive(Debug, Clone)]
pub enum EmailDeliveryStatus {
    Sent { provider_message_id: String },
    Preview,
    Failed { error: String },
}

pub trait EmailProvider: Send + Sync {
    fn send(&self, email: OutboundEmail) -> BoxFuture<'_, EmailDeliveryStatus>;
}

#[derive(Debug, Clone)]
pub struct PaymentRequest {
    pub amount_cents: i64,
    pub code: String,
    pub email: String,
    pub test_card_last4: Option<String>,
}

#[derive(Debug, Clone)]
pub enum PaymentOutcome {
    Succeeded { payment_ref: String, mode: String },
    Declined { reason: String },
}

/// Clean payment boundary: ships with built-in test-mode ACID checkout today
/// and lets Orion drop in live Stripe in a single implementation later.
pub trait PaymentGateway: Send + Sync {
    fn charge(&self, req: PaymentRequest) -> BoxFuture<'_, PaymentOutcome>;
}

pub trait ResultWriter: Send + Sync {
    fn write_brief<'a>(&'a self, answers: &'a BTreeMap<usize, usize>) -> BoxFuture<'a, SleepBrief>;
}
