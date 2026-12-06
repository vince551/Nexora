-- Make Paystack a first-class provider while preserving historical MPESA records.
ALTER TYPE "PaymentProvider" ADD VALUE IF NOT EXISTS 'PAYSTACK';
