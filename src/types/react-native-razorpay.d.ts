declare module "react-native-razorpay" {
  export interface RazorpayOptions {
    key: string;
    amount: number | string;
    currency?: string;
    name?: string;
    description?: string;
    image?: string;
    order_id?: string;
    prefill?: {
      name?: string;
      email?: string;
      contact?: string;
    };
    notes?: Record<string, string>;
    theme?: {
      color?: string;
      hide_topbar?: boolean;
    };
    modal?: {
      backdropclose?: boolean;
      escape?: boolean;
      handleback?: boolean;
      confirm_close?: boolean;
      animation?: boolean;
    };
    retry?: {
      enabled?: boolean;
      max_count?: number;
    };
    timeout?: number;
    readonly?: {
      email?: boolean;
      contact?: boolean;
      name?: boolean;
    };
    hidden?: {
      email?: boolean;
      contact?: boolean;
    };
  }

  export interface PaymentSuccessData {
    razorpay_payment_id: string;
    razorpay_order_id?: string;
    razorpay_signature?: string;
  }

  export interface PaymentErrorData {
    code: number;
    description: string;
    source?: string;
    step?: string;
    reason?: string;
    metadata?: {
      order_id?: string;
      payment_id?: string;
    };
  }

  export interface RazorpayCheckoutStatic {
    open(options: RazorpayOptions): Promise<PaymentSuccessData>;
  }

  const RazorpayCheckout: RazorpayCheckoutStatic;
  export default RazorpayCheckout;
}
